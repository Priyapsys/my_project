// ============================================================
//  BLOCKCHAIN SERVICE — Multi-Chain Coordinator & Backward-Compatible Facade
// ============================================================

import { createHash } from 'crypto';
import { logger } from '../utils/logger';
import { getAllSettlementBatches } from '../modules/ledger';
import { getDb } from '../db/connection';
import { SolanaAdapter } from './blockchain/solanaAdapter';
import { StellarAdapter } from './blockchain/stellarAdapter';
import {
  BlockchainAdapter,
  ChainTxStatusResult,
  NetworkConfigInfo,
  NetworkHealthStatus,
  ProofSubmissionResult,
  ProofVerificationResult,
  SupportedChain,
} from './blockchain/types';

// ----------------------------
//  Adapter Registry
// ----------------------------

const adapters: Map<SupportedChain, BlockchainAdapter> = new Map();

export function registerBlockchainAdapter(adapter: BlockchainAdapter): void {
  adapters.set(adapter.chain, adapter);
}

// Register Solana (existing) and Stellar adapters
const solanaAdapter = new SolanaAdapter();
const stellarAdapter = new StellarAdapter();
registerBlockchainAdapter(solanaAdapter);
registerBlockchainAdapter(stellarAdapter);

export function getBlockchainAdapter(chain: SupportedChain): BlockchainAdapter {
  const adapter = adapters.get(chain);
  if (!adapter) {
    throw new Error(`Unsupported or unregistered blockchain adapter: ${chain}`);
  }
  return adapter;
}

export function getSupportedNetworks(): NetworkConfigInfo[] {
  return Array.from(adapters.values()).map((a) => a.getNetworkInfo());
}

export async function getNetworksHealth(): Promise<NetworkHealthStatus[]> {
  const list = Array.from(adapters.values());
  return Promise.all(list.map((adapter) => adapter.checkHealth()));
}

// ----------------------------
//  Internal helper — SHA-256 of any serialisable payload
// ----------------------------

export function hashBatchData(batchData: unknown): string {
  const raw = typeof batchData === 'string' ? batchData : JSON.stringify(batchData);
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

// ----------------------------
//  Multi-Chain Coordinator Methods
// ----------------------------

export async function submitBatchProof(
  chain: SupportedChain,
  batchId: string,
  batchHash: string
): Promise<ProofSubmissionResult> {
  const adapter = getBlockchainAdapter(chain);
  return adapter.submitProof(batchId, batchHash);
}

export async function verifyBatchProof(
  chain: SupportedChain,
  batchId: string,
  expectedHash: string,
  txHash?: string | null
): Promise<ProofVerificationResult> {
  const adapter = getBlockchainAdapter(chain);
  return adapter.verifyProof(batchId, expectedHash, txHash);
}

export async function getBlockchainTransactionDetails(
  chain: SupportedChain,
  txHash: string
): Promise<ChainTxStatusResult & { explorerUrl: string }> {
  const adapter = getBlockchainAdapter(chain);
  const status = await adapter.getTransactionStatus(txHash);
  return {
    ...status,
    explorerUrl: adapter.getExplorerUrl(txHash),
  };
}

// ----------------------------
//  Backward-Compatible Solana Exports
// ----------------------------

export async function sendBatchToBlockchain(
  batchId: string,
  batchHash: string
): Promise<{ txHash: string; explorerUrl: string }> {
  const res = await getBlockchainAdapter('solana').submitProof(batchId, batchHash);
  return { txHash: res.txHash, explorerUrl: res.explorerUrl };
}

export async function getChainStats(): Promise<{
  totalBatchesAnchored: number;
  totalTransactionsAnchored: number;
}> {
  const batches = await getAllSettlementBatches();
  const anchored = batches.filter((b) => b.status === 'confirmed' || b.status === 'anchored');
  return {
    totalBatchesAnchored: anchored.length,
    totalTransactionsAnchored: 0,
  };
}

export async function getAllRecords(): Promise<any[]> {
  const { getAllSettlementProofs } = await import('../modules/ledger');
  const batches = await getAllSettlementBatches();
  const proofs = await getAllSettlementProofs().catch(() => []);
  const proofsByBatch = new Map<string, typeof proofs>();
  for (const p of proofs) {
    const arr = proofsByBatch.get(p.batch_id) ?? [];
    arr.push(p);
    proofsByBatch.set(p.batch_id, arr);
  }

  return batches.map((b) => {
    const batchProofs = proofsByBatch.get(b.batch_id) ?? [];
    const primaryProof = batchProofs[0];
    const primaryChain = (primaryProof?.chain ||
      (b.selected_network === 'stellar' ? 'stellar' : 'solana')) as SupportedChain;
    const adapter = getBlockchainAdapter(primaryChain);
    const txHash = primaryProof?.tx_hash ?? b.tx_hash ?? null;
    const explorerUrl =
      primaryProof?.explorer_url ?? (txHash ? adapter.getExplorerUrl(txHash) : null);

    return {
      batchId: b.batch_id,
      selectedNetwork: b.selected_network ?? primaryChain,
      txHash,
      batchHash: b.batch_hash,
      status: b.status,
      errorDetails: b.error_details ?? null,
      explorerUrl,
      anchoredAt: b.confirmed_at || b.created_at,
      proofs: batchProofs.map((p) => ({
        chain: p.chain,
        network: p.network,
        txHash: p.tx_hash,
        explorerUrl: p.explorer_url,
        status: p.status,
        errorDetails: p.error_details,
        submittedAt: p.submitted_at,
        confirmedAt: p.confirmed_at,
      })),
      batch: { transactionCount: 0, totalVolume: {} }, // Dummy for backward compatibility
    };
  });
}

export async function verifyBatchOnChain(
  batchId: string,
  expectedHash: string
): Promise<boolean> {
  const result = await getBlockchainAdapter('solana').verifyProof(batchId, expectedHash);
  return result.verified;
}

export async function reconcilePendingBatches(): Promise<{
  checked: number;
  resolved: number;
}> {
  const {
    getPendingSettlementBatches,
    getPendingSettlementProofs,
    upsertSettlementProof,
    updateSettlementBatchStatus,
  } = await import('../modules/ledger');

  const pendingProofs = await getPendingSettlementProofs().catch(() => []);
  let resolved = 0;

  for (const proof of pendingProofs) {
    if (!proof.tx_hash) {
      await upsertSettlementProof({
        ...proof,
        status: 'failed',
        error_details: proof.error_details || 'Missing transaction hash',
      });
      resolved++;
      continue;
    }

    try {
      const adapter = getBlockchainAdapter(proof.chain as SupportedChain);
      const txStatus = await adapter.getTransactionStatus(proof.tx_hash);
      if (txStatus.status === 'failed') {
        await upsertSettlementProof({
          ...proof,
          status: 'failed',
          error_details: txStatus.error || 'Transaction failed on-chain',
        });
        resolved++;
      } else if (txStatus.confirmed) {
        await upsertSettlementProof({
          ...proof,
          status: 'confirmed',
          confirmed_at: new Date(),
        });
        resolved++;
      }
    } catch {
      logger.warn(`Failed to check status for pending ${proof.chain} proof ${proof.batch_id}`);
    }
  }

  const pending = await getPendingSettlementBatches();
  const solana = getBlockchainAdapter('solana');

  for (const batch of pending) {
    if (!batch.tx_hash) {
      await updateSettlementBatchStatus(batch.batch_id, 'failed');
      resolved++;
      continue;
    }

    try {
      const chain = (batch.selected_network === 'stellar' ? 'stellar' : 'solana') as SupportedChain;
      const adapter = chain === 'stellar' ? getBlockchainAdapter('stellar') : solana;
      const txStatus = await adapter.getTransactionStatus(batch.tx_hash);
      if (txStatus.status === 'failed') {
        await updateSettlementBatchStatus(batch.batch_id, 'failed');
        resolved++;
      } else if (txStatus.confirmed) {
        await updateSettlementBatchStatus(batch.batch_id, 'confirmed', batch.tx_hash, new Date());
        resolved++;
      }
    } catch {
      logger.warn(`Failed to check status for pending batch ${batch.batch_id}`);
    }
  }

  // Check stuck withdrawals (> 30 mins in provider_pending)
  try {
    const db = getDb();
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);
    const stuckWithdrawals = await db('withdrawal_requests')
      .where('status', 'provider_pending')
      .where('updated_at', '<', thirtyMinutesAgo)
      .select('id', 'user_id', 'amount', 'currency', 'stripe_transfer_id', 'updated_at');

    if (stuckWithdrawals.length > 0) {
      logger.warn(
        `STUCK WITHDRAWALS ALERT: ${stuckWithdrawals.length} withdrawal(s) stuck in provider_pending > 30m`,
        {
          stuckIds: stuckWithdrawals.map((w) => w.id),
        }
      );
    }
  } catch (err) {
    logger.error('Failed to check for stuck withdrawals', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { checked: pending.length, resolved };
}
