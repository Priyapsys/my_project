/**
 * GlobalPay Task 3 — Concurrency, Invariant & Netting Load Test
 *
 * Scope: Single-machine concurrency & correctness validation against local PostgreSQL 16.
 * Uses NODE_ENV=test to activate the built-in rate-limit bypass (src/middleware/rateLimit.ts)
 * without modifying application source code.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { execSync } from 'child_process';
import { performance } from 'perf_hooks';
import Decimal from 'decimal.js';

// Load .env before importing app/db modules (no dotenv package dependency)
function loadDotEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();
process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'postgres';
process.env.STRIPE_TEST_KEY = 'sk_test_mock';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'loadtest-ephemeral-secret';
}

import app from '../src/server';
import { initDatabase, closeDatabase, getDb } from '../src/db/connection';
import { ensureUser } from '../src/modules/users';
import { seedKyc } from '../src/middleware/kyc';
import { setBalance, getBalanceForCurrency, getPendingWithdrawalHolds, getAvailableBalance } from '../src/modules/ledger';
import { seedReserves, getReserve } from '../src/modules/treasury';
import { issueToken } from '../src/middleware/auth';
import { runSettlement } from '../src/services/settlementService';
import { Transaction } from '../src/utils/types';
import { v4 as uuidv4 } from 'uuid';

interface ConcurrencyRunReport {
  operation: 'transfer' | 'withdraw';
  concurrency: number;
  initialBalance: string;
  requestAmount: string;
  maxAllowedSuccesses: number;
  requestsSent: number;
  succeeded: number;
  rejectedInsufficientFunds: number;
  otherErrors: number;
  otherErrorBreakdown: Record<string, number>;
  p50LatencyMs: number;
  p95LatencyMs: number;
  wallClockMs: number;
  throughputReqPerSec: number;
  invariantsPassed: boolean;
  invariantDetails: Record<string, unknown>;
}

interface IdempotencyRunReport {
  operation: 'transfer' | 'withdraw';
  concurrency: number;
  idempotencyKey: string;
  requestsSent: number;
  status200Original: number;
  status200Replayed: number;
  status409InProgress: number;
  otherStatuses: Record<string, number>;
  effectCountInDb: number;
  finalSenderBalance: string;
  finalReceiverOrHold: string;
  p50LatencyMs: number;
  p95LatencyMs: number;
  wallClockMs: number;
  invariantPassed: boolean;
}

interface NettingTrialDetail {
  trial: number;
  seed: number;
  transactionsIn: number;
  batchesProduced: number;
  distinctParticipantCurrencyPairs: number;
  nonZeroNetPositions: number;
  grossVolumeUSD: string;
  netPayableSumUSD: string;
  reductionPct: number;
  elapsedMs: number;
}

interface NettingAuditReport {
  workload: string;
  distribution: 'uniform' | 'skewed_80_20';
  participants: number;
  transactionsIn: number;
  trials: number;
  batchesProducedPerTrial: number;
  distinctPairsMean: number;
  distinctPairsSampleTrial1: number;
  nonZeroPositionsMean: number;
  nonZeroPositionsSampleTrial1: number;
  reductionMeanPct: number;
  reductionStdDevPct: number;
  reductionMinPct: number;
  reductionMaxPct: number;
  grossVolumeMeanUSD: string;
  netPayableMeanUSD: string;
  elapsedMeanMs: number;
  sampleTrial1: NettingTrialDetail;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return Number(sorted[Math.max(0, Math.min(idx, sorted.length - 1))].toFixed(2));
}

async function resetTestTables(): Promise<void> {
  const db = getDb();
  await db('withdrawal_requests').del();
  await db('idempotency_keys').del();
  await db('settlement_queue').del();
  await db('transactions').del();
  await db('settlement_batches').del();
}

async function ensureVerifiedUser(userId: string, balanceUsd: string): Promise<string> {
  await ensureUser(userId, 'LoadTestPass123!', 'user');
  await seedKyc([userId]);
  await setBalance(userId, 'USD', balanceUsd);
  return issueToken(userId);
}

async function runConcurrentTransfers(
  baseUrl: string,
  concurrency: number
): Promise<ConcurrencyRunReport> {
  const initialSender = '100.00';
  const initialReceiver = '0.00';
  const initialTreasury = '1000000.00';
  const amount = '15.00';
  const maxAllowedSuccesses = Math.floor(Number(initialSender) / Number(amount));

  await resetTestTables();
  const senderToken = await ensureVerifiedUser('lt_sender', initialSender);
  await ensureVerifiedUser('lt_receiver', initialReceiver);
  await seedReserves({ USD: initialTreasury });

  const latencies: number[] = [];
  let succeeded = 0;
  let rejectedInsufficientFunds = 0;
  let otherErrors = 0;
  const otherErrorBreakdown: Record<string, number> = {};

  const startWall = performance.now();
  const requests = Array.from({ length: concurrency }, async (_, i) => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/transfer`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${senderToken}`,
        'Idempotency-Key': `lt-tx-${concurrency}-${i}-${uuidv4()}`,
      },
      body: JSON.stringify({
        senderId: 'lt_sender',
        receiverId: 'lt_receiver',
        amount,
        sourceCurrency: 'USD',
        destCurrency: 'USD',
      }),
    });
    const body = (await res.json()) as any;
    latencies.push(performance.now() - t0);

    if (res.status === 200 && body.success) {
      succeeded++;
    } else if (body?.code === 'INSUFFICIENT_FUNDS') {
      rejectedInsufficientFunds++;
    } else {
      otherErrors++;
      const key = `${res.status}:${body?.code || 'UNKNOWN'}`;
      otherErrorBreakdown[key] = (otherErrorBreakdown[key] || 0) + 1;
    }
  });

  await Promise.all(requests);
  const wallClockMs = Number((performance.now() - startWall).toFixed(2));
  latencies.sort((a, b) => a - b);

  const finalSender = await getBalanceForCurrency('lt_sender', 'USD');
  const finalReceiver = await getBalanceForCurrency('lt_receiver', 'USD');
  const finalTreasury = await getReserve('USD');

  const initialTotal = new Decimal(initialSender).plus(initialReceiver).plus(initialTreasury);
  const finalTotal = new Decimal(finalSender).plus(finalReceiver).plus(finalTreasury);
  const senderDec = new Decimal(finalSender);
  const receiverDec = new Decimal(finalReceiver);

  const invariantsPassed =
    otherErrors === 0 &&
    senderDec.gte(0) &&
    finalTotal.eq(initialTotal) &&
    succeeded <= maxAllowedSuccesses &&
    receiverDec.eq(new Decimal(amount).times(succeeded));

  if (!invariantsPassed) {
    throw new Error(
      `Transfer invariant failed at concurrency=${concurrency}: sender=${finalSender}, receiver=${finalReceiver}, treasury=${finalTreasury}, succeeded=${succeeded}`
    );
  }

  return {
    operation: 'transfer',
    concurrency,
    initialBalance: initialSender,
    requestAmount: amount,
    maxAllowedSuccesses,
    requestsSent: concurrency,
    succeeded,
    rejectedInsufficientFunds,
    otherErrors,
    otherErrorBreakdown,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    wallClockMs,
    throughputReqPerSec: Number(((concurrency / wallClockMs) * 1000).toFixed(2)),
    invariantsPassed,
    invariantDetails: {
      finalSender,
      finalReceiver,
      finalTreasury,
      initialTotal: initialTotal.toFixed(2),
      finalTotal: finalTotal.toFixed(2),
      conserved: finalTotal.eq(initialTotal),
    },
  };
}

async function runConcurrentWithdrawals(
  baseUrl: string,
  concurrency: number
): Promise<ConcurrencyRunReport> {
  const initialBalance = '100.00';
  const amount = '15.00';
  const maxAllowedSuccesses = Math.floor(Number(initialBalance) / Number(amount));

  await resetTestTables();
  const userToken = await ensureVerifiedUser('lt_withdrawer', initialBalance);

  const latencies: number[] = [];
  let succeeded = 0;
  let rejectedInsufficientFunds = 0;
  let otherErrors = 0;
  const otherErrorBreakdown: Record<string, number> = {};

  const startWall = performance.now();
  const requests = Array.from({ length: concurrency }, async (_, i) => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/withdraw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
        'Idempotency-Key': `lt-wd-${concurrency}-${i}-${uuidv4()}`,
      },
      body: JSON.stringify({
        amount,
        destinationAccountId: 'acct_loadtest_mock',
      }),
    });
    const body = (await res.json()) as any;
    latencies.push(performance.now() - t0);

    if (res.status === 200 && body.success) {
      succeeded++;
    } else if (body?.code === 'INSUFFICIENT_FUNDS') {
      rejectedInsufficientFunds++;
    } else {
      otherErrors++;
      const key = `${res.status}:${body?.code || 'UNKNOWN'}`;
      otherErrorBreakdown[key] = (otherErrorBreakdown[key] || 0) + 1;
    }
  });

  await Promise.all(requests);
  const wallClockMs = Number((performance.now() - startWall).toFixed(2));
  latencies.sort((a, b) => a - b);

  const totalBalance = await getBalanceForCurrency('lt_withdrawer', 'USD');
  const pendingHolds = await getPendingWithdrawalHolds('lt_withdrawer', 'USD');
  const availableBalance = await getAvailableBalance('lt_withdrawer', 'USD');

  const db = getDb();
  const holdRows = await db('withdrawal_requests')
    .where({ user_id: 'lt_withdrawer' })
    .whereIn('status', ['created', 'provider_pending'])
    .count('* as c')
    .first();
  const holdCount = Number(holdRows?.c ?? 0);

  const invariantsPassed =
    otherErrors === 0 &&
    new Decimal(availableBalance).gte(0) &&
    new Decimal(totalBalance).eq(initialBalance) &&
    new Decimal(pendingHolds).eq(new Decimal(amount).times(succeeded)) &&
    holdCount === succeeded &&
    succeeded <= maxAllowedSuccesses;

  if (!invariantsPassed) {
    throw new Error(
      `Withdrawal invariant failed at concurrency=${concurrency}: total=${totalBalance}, holds=${pendingHolds}, available=${availableBalance}, succeeded=${succeeded}, holdCount=${holdCount}`
    );
  }

  return {
    operation: 'withdraw',
    concurrency,
    initialBalance,
    requestAmount: amount,
    maxAllowedSuccesses,
    requestsSent: concurrency,
    succeeded,
    rejectedInsufficientFunds,
    otherErrors,
    otherErrorBreakdown,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    wallClockMs,
    throughputReqPerSec: Number(((concurrency / wallClockMs) * 1000).toFixed(2)),
    invariantsPassed,
    invariantDetails: {
      totalBalance,
      pendingHolds,
      availableBalance,
      holdCount,
    },
  };
}

async function runIdempotencyBurst(
  baseUrl: string,
  operation: 'transfer' | 'withdraw',
  concurrency: number
): Promise<IdempotencyRunReport> {
  await resetTestTables();
  const token = await ensureVerifiedUser('lt_idem_sender', '100.00');
  await ensureVerifiedUser('lt_idem_receiver', '0.00');
  await seedReserves({ USD: '1000000.00' });

  const idempotencyKey = `lt-idem-${operation}-${uuidv4()}`;
  const latencies: number[] = [];
  let status200Original = 0;
  let status200Replayed = 0;
  let status409InProgress = 0;
  const otherStatuses: Record<string, number> = {};

  const startWall = performance.now();
  const requests = Array.from({ length: concurrency }, async () => {
    const t0 = performance.now();
    const url = operation === 'transfer' ? `${baseUrl}/api/transfer` : `${baseUrl}/api/withdraw`;
    const payload =
      operation === 'transfer'
        ? {
            senderId: 'lt_idem_sender',
            receiverId: 'lt_idem_receiver',
            amount: '15.00',
            sourceCurrency: 'USD',
            destCurrency: 'USD',
          }
        : {
            amount: '15.00',
            destinationAccountId: 'acct_loadtest_mock',
          };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
    await res.text();
    latencies.push(performance.now() - t0);

    if (res.status === 200) {
      if (res.headers.get('idempotent-replayed') === 'true') {
        status200Replayed++;
      } else {
        status200Original++;
      }
    } else if (res.status === 409) {
      status409InProgress++;
    } else {
      const k = String(res.status);
      otherStatuses[k] = (otherStatuses[k] || 0) + 1;
    }
  });

  await Promise.all(requests);
  const wallClockMs = Number((performance.now() - startWall).toFixed(2));
  latencies.sort((a, b) => a - b);

  const db = getDb();
  let effectCountInDb = 0;
  let finalSenderBalance = await getBalanceForCurrency('lt_idem_sender', 'USD');
  let finalReceiverOrHold = '0.00';
  let invariantPassed = false;

  if (operation === 'transfer') {
    const row = await db('transactions').where({ sender: 'lt_idem_sender' }).count('* as c').first();
    effectCountInDb = Number(row?.c ?? 0);
    finalReceiverOrHold = await getBalanceForCurrency('lt_idem_receiver', 'USD');
    invariantPassed =
      status200Original === 1 &&
      effectCountInDb === 1 &&
      new Decimal(finalSenderBalance).eq('85.00') &&
      new Decimal(finalReceiverOrHold).eq('15.00') &&
      Object.keys(otherStatuses).length === 0;
  } else {
    const row = await db('withdrawal_requests').where({ user_id: 'lt_idem_sender' }).count('* as c').first();
    effectCountInDb = Number(row?.c ?? 0);
    finalReceiverOrHold = await getPendingWithdrawalHolds('lt_idem_sender', 'USD');
    invariantPassed =
      status200Original === 1 &&
      effectCountInDb === 1 &&
      new Decimal(finalSenderBalance).eq('100.00') &&
      new Decimal(finalReceiverOrHold).eq('15.00') &&
      Object.keys(otherStatuses).length === 0;
  }

  if (!invariantPassed) {
    throw new Error(
      `Idempotency invariant failed for ${operation}: original=${status200Original}, effectCount=${effectCountInDb}, sender=${finalSenderBalance}, receiverOrHold=${finalReceiverOrHold}`
    );
  }

  return {
    operation,
    concurrency,
    idempotencyKey,
    requestsSent: concurrency,
    status200Original,
    status200Replayed,
    status409InProgress,
    otherStatuses,
    effectCountInDb,
    finalSenderBalance,
    finalReceiverOrHold,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    wallClockMs,
    invariantPassed,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const m = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - m) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

async function runNettingTrial(
  P: number,
  N: number,
  trial: number,
  seed: number,
  distribution: 'uniform' | 'skewed_80_20'
): Promise<NettingTrialDetail> {
  await resetTestTables();
  const db = getDb();
  const rng = mulberry32(seed);

  const participants = Array.from({ length: P }, (_, i) => `net_p_${i}`);
  const hotCount = Math.max(1, Math.floor(P * 0.2));
  const pickParticipant = (): number => {
    if (distribution === 'skewed_80_20' && P > hotCount) {
      // 80% of selections hit the top 20% "hot" participants
      if (rng() < 0.8) {
        return Math.floor(rng() * hotCount);
      }
      return hotCount + Math.floor(rng() * (P - hotCount));
    }
    return Math.floor(rng() * P);
  };

  const netMap: Record<string, Decimal> = {};
  let grossVolume = new Decimal(0);
  const txs: Transaction[] = [];
  const now = new Date();

  for (let i = 0; i < N; i++) {
    const sIdx = pickParticipant();
    let rIdx = pickParticipant();
    if (rIdx === sIdx) {
      rIdx = (sIdx + 1 + Math.floor(rng() * (P - 1))) % P;
    }
    const sender = participants[sIdx];
    const receiver = participants[rIdx];
    // Uniform random dollar amount in [$5.00, $100.00]
    const amtNum = 5 + Math.floor(rng() * 96);
    const amtStr = amtNum.toFixed(2);
    grossVolume = grossVolume.plus(amtStr);

    const sKey = `${sender}|USD`;
    const rKey = `${receiver}|USD`;
    netMap[sKey] = (netMap[sKey] ?? new Decimal(0)).minus(amtStr);
    netMap[rKey] = (netMap[rKey] ?? new Decimal(0)).plus(amtStr);

    txs.push({
      txId: `net-tx-${P}-${N}-${trial}-${i}-${uuidv4().slice(0, 8)}`,
      sender,
      receiver,
      originalAmount: amtStr,
      convertedAmount: amtStr,
      sourceCurrency: 'USD',
      destCurrency: 'USD',
      rate: '1',
      complianceScore: 10,
      status: 'completed',
      timestamp: now,
    });
  }

  // Bulk insert in chunks of 1000 inside a single DB transaction (same schema as enqueue)
  await db.transaction(async (trx) => {
    const CHUNK = 1000;
    for (let offset = 0; offset < txs.length; offset += CHUNK) {
      const slice = txs.slice(offset, offset + CHUNK);
      await trx('transactions').insert(
        slice.map((t) => ({
          tx_id: t.txId,
          sender: t.sender,
          receiver: t.receiver,
          original_amount: t.originalAmount,
          converted_amount: t.convertedAmount,
          source_currency: t.sourceCurrency,
          dest_currency: t.destCurrency,
          rate: t.rate,
          compliance_score: t.complianceScore,
          status: t.status,
          batch_id: null,
          created_at: t.timestamp,
        }))
      );
      await trx('settlement_queue').insert(
        slice.map((t) => ({
          id: uuidv4(),
          tx_id: t.txId,
          sender: t.sender,
          receiver: t.receiver,
          original_amount: t.originalAmount,
          converted_amount: t.convertedAmount,
          source_currency: t.sourceCurrency,
          dest_currency: t.destCurrency,
          rate: t.rate,
          compliance_score: t.complianceScore,
          status: 'pending',
          batch_id: null,
          created_at: t.timestamp,
        }))
      );
    }
  });

  const t0 = performance.now();
  await runSettlement();
  const elapsedMs = Number((performance.now() - t0).toFixed(2));

  const batchCountRow = await db('settlement_batches').count('* as c').first();
  const batchesProduced = Number(batchCountRow?.c ?? 0);

  let netPayableSum = new Decimal(0);
  let nonZeroNetPositions = 0;
  for (const val of Object.values(netMap)) {
    if (!val.eq(0)) nonZeroNetPositions++;
    if (val.gt(0)) netPayableSum = netPayableSum.plus(val);
  }

  const reductionPct = grossVolume.gt(0)
    ? Number(new Decimal(1).minus(netPayableSum.div(grossVolume)).times(100).toFixed(4))
    : 0;

  return {
    trial,
    seed,
    transactionsIn: N,
    batchesProduced,
    distinctParticipantCurrencyPairs: Object.keys(netMap).length,
    nonZeroNetPositions,
    grossVolumeUSD: grossVolume.toFixed(2),
    netPayableSumUSD: netPayableSum.toFixed(2),
    reductionPct,
    elapsedMs,
  };
}

async function runNettingAudit(
  P: number,
  N: number,
  trials: number,
  distribution: 'uniform' | 'skewed_80_20',
  baseSeed: number
): Promise<NettingAuditReport> {
  const details: NettingTrialDetail[] = [];
  for (let t = 0; t < trials; t++) {
    details.push(await runNettingTrial(P, N, t + 1, baseSeed + t * 1013, distribution));
  }

  const reductions = details.map((d) => d.reductionPct);
  const distincts = details.map((d) => d.distinctParticipantCurrencyPairs);
  const nonZeros = details.map((d) => d.nonZeroNetPositions);
  const grosses = details.map((d) => Number(d.grossVolumeUSD));
  const nets = details.map((d) => Number(d.netPayableSumUSD));
  const elapsed = details.map((d) => d.elapsedMs);

  return {
    workload: `${distribution}_P${P}_N${N}`,
    distribution,
    participants: P,
    transactionsIn: N,
    trials,
    batchesProducedPerTrial: details[0].batchesProduced,
    distinctPairsMean: Number(mean(distincts).toFixed(2)),
    distinctPairsSampleTrial1: details[0].distinctParticipantCurrencyPairs,
    nonZeroPositionsMean: Number(mean(nonZeros).toFixed(2)),
    nonZeroPositionsSampleTrial1: details[0].nonZeroNetPositions,
    reductionMeanPct: Number(mean(reductions).toFixed(2)),
    reductionStdDevPct: Number(stdDev(reductions).toFixed(2)),
    reductionMinPct: Number(Math.min(...reductions).toFixed(2)),
    reductionMaxPct: Number(Math.max(...reductions).toFixed(2)),
    grossVolumeMeanUSD: mean(grosses).toFixed(2),
    netPayableMeanUSD: mean(nets).toFixed(2),
    elapsedMeanMs: Number(mean(elapsed).toFixed(2)),
    sampleTrial1: details[0],
  };
}

async function main(): Promise<void> {
  const nettingOnly = process.argv.includes('--netting-only');
  await initDatabase();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const db = getDb();
    const pgVerRes = await db.raw('SELECT version()');
    const pgVersion = pgVerRes.rows?.[0]?.version || String(pgVerRes);
    const gitCommit = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const cpus = os.cpus();

    const outDir = path.resolve(process.cwd(), 'docs', 'evidence');
    fs.mkdirSync(outDir, { recursive: true });
    const resultsPath = path.join(outDir, 'loadtest-results.json');
    const existingReport =
      nettingOnly && fs.existsSync(resultsPath)
        ? JSON.parse(fs.readFileSync(resultsPath, 'utf8'))
        : null;

    const transferRuns: ConcurrencyRunReport[] = existingReport?.transferConcurrency ?? [];
    const withdrawRuns: ConcurrencyRunReport[] = existingReport?.withdrawalConcurrency ?? [];
    const idempotencyRuns: IdempotencyRunReport[] = existingReport?.idempotencyConcurrency ?? [];

    if (!nettingOnly) {
      for (const c of [10, 50, 100]) {
        transferRuns.push(await runConcurrentTransfers(baseUrl, c));
      }
      for (const c of [10, 50, 100]) {
        withdrawRuns.push(await runConcurrentWithdrawals(baseUrl, c));
      }
      idempotencyRuns.push(
        await runIdempotencyBurst(baseUrl, 'transfer', 25),
        await runIdempotencyBurst(baseUrl, 'withdraw', 25)
      );
    }

    const nettingAuditRuns: NettingAuditReport[] = [];
    let seedBase = 20261216;
    for (const P of [10, 50, 200]) {
      for (const N of [100, 1000, 10000]) {
        nettingAuditRuns.push(await runNettingAudit(P, N, 20, 'uniform', seedBase));
        seedBase += 50000;
      }
    }
    // Skewed workload: 20% of participants account for 80% of transactions
    nettingAuditRuns.push(await runNettingAudit(50, 1000, 20, 'skewed_80_20', seedBase));

    // Clean up loadtest rows so DB remains tidy
    await resetTestTables();

    const report = {
      timestamp: new Date().toISOString(),
      commit: gitCommit,
      machine: {
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        cpuModel: cpus[0]?.model || 'unknown',
        cpuLogicalCores: cpus.length,
        totalRamGB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
        nodeVersion: process.version,
        postgresVersion: pgVersion,
      },
      transferConcurrency: transferRuns,
      withdrawalConcurrency: withdrawRuns,
      idempotencyConcurrency: idempotencyRuns,
      nettingScale: nettingAuditRuns,
    };

    fs.writeFileSync(resultsPath, JSON.stringify(report, null, 2));

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
  }
}

main().catch((err) => {
  console.error('LOADTEST_FAILED:', err);
  process.exit(1);
});
