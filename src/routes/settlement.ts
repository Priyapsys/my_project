// ============================================================
//  ROUTE: /api/settlement — Multi-Chain Settlement & Verification
// ============================================================

import { Router, Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { adminMiddleware } from '../middleware/admin';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { transferRateLimiter } from '../middleware/rateLimit';
import { validateBody } from '../middleware/validation';
import { settlementRunSchema } from '../schemas';
import { runSettlement } from '../services/settlementService';
import { getSettlementStats } from '../modules/settlement';
import {
  getChainStats,
  getAllRecords,
  verifyBatchProof,
  getSupportedNetworks,
  getNetworksHealth,
  getBlockchainTransactionDetails,
  reconcilePendingBatches,
} from '../services/blockchainService';
import { SupportedChain } from '../services/blockchain/types';
import { AuthenticatedRequest } from '../utils/types';
import { getSettlementBatch, getSettlementProofsByBatchId } from '../modules/ledger';
import { logger } from '../utils/logger';

const router = Router();

// GET /api/settlement/networks — supported blockchain networks & config
router.get(
  '/networks',
  authMiddleware,
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    const networks = getSupportedNetworks();
    res.status(200).json({
      success: true,
      data: {
        defaultNetwork: 'solana',
        supportedSelections: ['solana', 'stellar', 'both'],
        networks,
      },
      timestamp: new Date().toISOString(),
    });
  }
);

// GET /api/settlement/networks/health — live RPC health for Solana & Stellar
router.get(
  '/networks/health',
  authMiddleware,
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    const health = await getNetworksHealth();
    res.status(200).json({
      success: true,
      data: {
        networks: health,
      },
      timestamp: new Date().toISOString(),
    });
  }
);

// POST /api/settlement/run — trigger batch settlement on selected network
router.post(
  '/run',
  authMiddleware,
  adminMiddleware,
  transferRateLimiter,
  validateBody(settlementRunSchema),
  idempotencyMiddleware,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const selectedNetwork = (req.body?.network ?? 'solana') as 'solana' | 'stellar' | 'both';
      const result = await runSettlement({ network: selectedNetwork });

      const allConfirmed =
        result.proofs.length > 0 && result.proofs.every((p) => p.status === 'confirmed');
      const anyFailed = result.proofs.some((p) => p.status === 'failed');
      const statusLabel = anyFailed
        ? 'PARTIAL_FAILURE'
        : allConfirmed
        ? 'VERIFIED'
        : 'PENDING';

      res.status(200).json({
        success: true,
        data: {
          batchId: result.batchId,
          selectedNetwork: result.selectedNetwork,
          txHash: result.txHash,
          batchHash: result.batchHash,
          status: statusLabel,
          settlementLabel:
            statusLabel === 'VERIFIED'
              ? 'Settlement Secured'
              : statusLabel === 'PARTIAL_FAILURE'
              ? 'Partial Chain Failure'
              : 'Awaiting Confirmation',
          explorerUrl: result.explorerUrl,
          transactionCount: result.transactionCount,
          totalVolume: result.totalVolume,
          timestamp: result.timestamp,
          proofs: result.proofs,
          partialFailure: Boolean(result.partialFailure),
          message:
            statusLabel === 'VERIFIED'
              ? 'Settlement batch successfully anchored to blockchain.'
              : 'Settlement batch submitted; check per-chain proof statuses.',
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Settlement failed';
      logger.error(`Settlement run failed`, { error: message });

      const isEmpty = message.includes('EMPTY_QUEUE');
      res.status(isEmpty ? 400 : 500).json({
        success: false,
        error: message,
        code: isEmpty ? 'EMPTY_QUEUE' : 'SETTLEMENT_ERROR',
        timestamp: new Date().toISOString(),
      });
    }
  }
);

// GET /api/settlement/status — queue + chain stats + networks
router.get('/status', authMiddleware, async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  const settlementStats = await getSettlementStats();
  const chainStats = await getChainStats();
  const networks = getSupportedNetworks();

  res.status(200).json({
    success: true,
    data: {
      queue: settlementStats,
      blockchain: chainStats,
      networks,
    },
    timestamp: new Date().toISOString(),
  });
});

// GET /api/settlement/history — all blockchain records
router.get(
  '/history',
  authMiddleware,
  adminMiddleware,
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    const records = await getAllRecords();

    res.status(200).json({
      success: true,
      data: {
        count: records.length,
        batches: records.map((r: any) => {
          const derivedStatus =
            r.status === 'confirmed' || r.status === 'anchored'
              ? 'VERIFIED'
              : r.status === 'failed'
              ? 'FAILED'
              : r.txHash
              ? 'VERIFIED'
              : 'PENDING';

          return {
            batchId: r.batchId,
            selectedNetwork: r.selectedNetwork ?? 'solana',
            txHash: r.txHash,
            batchHash: r.batchHash,
            explorerUrl: r.explorerUrl ?? null,
            status: derivedStatus,
            errorDetails: r.errorDetails ?? null,
            proofs: r.proofs ?? [],
            transactionCount: r.batch.transactionCount,
            totalVolume: r.batch.totalVolume,
            anchoredAt: r.anchoredAt
              ? r.anchoredAt instanceof Date
                ? r.anchoredAt.toISOString()
                : new Date(r.anchoredAt).toISOString()
              : new Date().toISOString(),
          };
        }),
      },
      timestamp: new Date().toISOString(),
    });
  }
);

// GET /api/settlement/:batchId/verify — verify on-chain proof(s)
router.get(
  '/:batchId/verify',
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const { batchId } = req.params;
      const requestedChain =
        typeof req.query.network === 'string' ? req.query.network.trim().toLowerCase() : undefined;

      if (requestedChain && requestedChain !== 'solana' && requestedChain !== 'stellar') {
        res.status(400).json({
          success: false,
          error: "Invalid network query parameter. Expected 'solana' or 'stellar'.",
          code: 'VALIDATION',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const batch = await getSettlementBatch(batchId);
      if (!batch) {
        res.status(404).json({
          success: false,
          error: 'Batch not found',
          code: 'NOT_FOUND',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const storedProofs = await getSettlementProofsByBatchId(batchId).catch(() => []);
      const targets =
        storedProofs.length > 0
          ? storedProofs.filter((p) => !requestedChain || p.chain === requestedChain)
          : [
              {
                chain: (requestedChain ||
                  (batch.selected_network === 'stellar' ? 'stellar' : 'solana')) as SupportedChain,
                tx_hash: batch.tx_hash,
              },
            ];

      if (targets.length === 0) {
        res.status(404).json({
          success: false,
          error: `No proof found for batch ${batchId} on network ${requestedChain}`,
          code: 'NOT_FOUND',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const verifications = await Promise.all(
        targets.map((t) =>
          verifyBatchProof(t.chain as SupportedChain, batchId, batch.batch_hash, t.tx_hash)
        )
      );

      const allVerified = verifications.every((v) => v.verified);
      const primary = verifications[0];

      res.status(200).json({
        success: true,
        data: {
          batchId,
          batchHash: batch.batch_hash,
          txHash: primary.txHash,
          explorerUrl: primary.explorerUrl,
          verified: allVerified,
          verifications,
          message: allVerified
            ? 'Batch signature matches on-chain record(s).'
            : 'Batch signature verification failed or pending.',
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Verification failed';
      res.status(500).json({
        success: false,
        error: message,
        code: 'VERIFY_ERROR',
        timestamp: new Date().toISOString(),
      });
    }
  }
);

// GET /api/settlement/:batchId/tx — live blockchain transaction details
router.get(
  '/:batchId/tx',
  authMiddleware,
  async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const { batchId } = req.params;
      const batch = await getSettlementBatch(batchId);
      if (!batch) {
        res.status(404).json({
          success: false,
          error: 'Batch not found',
          code: 'NOT_FOUND',
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const storedProofs = await getSettlementProofsByBatchId(batchId).catch(() => []);
      const targets =
        storedProofs.length > 0
          ? storedProofs
          : batch.tx_hash
          ? [
              {
                chain: (batch.selected_network === 'stellar'
                  ? 'stellar'
                  : 'solana') as SupportedChain,
                tx_hash: batch.tx_hash,
              },
            ]
          : [];

      const transactions = await Promise.all(
        targets
          .filter((t) => Boolean(t.tx_hash))
          .map((t) => getBlockchainTransactionDetails(t.chain as SupportedChain, t.tx_hash!))
      );

      res.status(200).json({
        success: true,
        data: {
          batchId,
          batchHash: batch.batch_hash,
          selectedNetwork: batch.selected_network ?? 'solana',
          transactions,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch transaction details';
      res.status(500).json({
        success: false,
        error: message,
        code: 'TX_LOOKUP_ERROR',
        timestamp: new Date().toISOString(),
      });
    }
  }
);

// POST /api/settlement/reconcile — reconcile pending batches & proofs
router.post(
  '/reconcile',
  authMiddleware,
  adminMiddleware,
  async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const result = await reconcilePendingBatches();
      res.status(200).json({
        success: true,
        data: result,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Reconciliation failed';
      res.status(500).json({
        success: false,
        error: message,
        code: 'RECONCILE_ERROR',
        timestamp: new Date().toISOString(),
      });
    }
  }
);

export default router;
