import fs from 'fs';
import path from 'path';
import request from 'supertest';
import app from '../../src/server';
import { initDatabase, closeDatabase } from '../../src/db/connection';
import { ensureUser } from '../../src/modules/users';
import { seedKyc } from '../../src/middleware/kyc';
import { setBalance } from '../../src/modules/ledger';
import { seedReserves } from '../../src/modules/treasury';
import { issueToken } from '../../src/middleware/auth';
import { StellarAdapter } from '../../src/services/blockchain/stellarAdapter';
import { SettlementAnchorFailedError } from '../../src/utils/errors';

function loadDotEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) {
      const k = t.slice(0, i).trim();
      const v = t.slice(i + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

loadDotEnv();

const isLiveStellar =
  process.env.STELLAR_LIVE_TEST === 'true' &&
  Boolean(process.env.STELLAR_CONTRACT_ID) &&
  Boolean(process.env.STELLAR_SECRET_KEY);

const describeLive = isLiveStellar ? describe : describe.skip;

describeLive('Stellar Testnet Live Integration Tests', () => {
  let adminToken: string;

  beforeAll(async () => {
    await initDatabase();
    await ensureUser('alice', 'DemoPassword123!', 'admin');
    await ensureUser('bob', 'DemoPassword123!', 'user');
    await seedKyc(['alice', 'bob']);
    await setBalance('alice', 'USD', '10000');
    await seedReserves({ USD: 1_000_000 });
    adminToken = issueToken('alice');
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('connects to Stellar Testnet RPC and reports healthy', async () => {
    const adapter = new StellarAdapter();
    const health = await adapter.checkHealth();
    expect(health.healthy).toBe(true);
    expect(health.network).toBe('testnet');
    expect(health.slotOrLedger).toBeGreaterThan(0);
  }, 30000);

  it('anchors a real settlement batch to Soroban contract on Stellar Testnet, verifies it, and rejects duplicate batch IDs', async () => {
    // 1. Create transfer so settlement queue is non-empty
    const txRes = await request(app)
      .post('/api/transfer')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `stellar-live-tx-${Date.now()}`)
      .send({
        senderId: 'alice',
        receiverId: 'bob',
        amount: '42.50',
        sourceCurrency: 'USD',
        destCurrency: 'USD',
      });
    expect(txRes.status).toBe(200);

    // 2. Run settlement on Stellar Testnet
    const settleRes = await request(app)
      .post('/api/settlement/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `stellar-live-settle-${Date.now()}`)
      .send({ network: 'stellar' });

    expect(settleRes.status).toBe(200);
    const { batchId, batchHash, txHash, explorerUrl, status } = settleRes.body.data;
    expect(status).toBe('VERIFIED');
    expect(txHash).toBeTruthy();
    expect(explorerUrl).toContain('stellar.expert/explorer/testnet/tx/');

    // 3. Verify proof on-chain via API
    const verifyRes = await request(app)
      .get(`/api/settlement/${batchId}/verify?network=stellar`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.verified).toBe(true);

    // 4. Inspect live transaction details
    const txDetailRes = await request(app)
      .get(`/api/settlement/${batchId}/tx`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(txDetailRes.status).toBe(200);
    expect(txDetailRes.body.data.transactions[0].confirmed).toBe(true);

    // 5. Confirm Soroban contract rejects duplicate batchId submission
    const adapter = new StellarAdapter();
    await expect(adapter.submitProof(batchId, batchHash)).rejects.toThrow(
      SettlementAnchorFailedError
    );
  }, 60000);
});
