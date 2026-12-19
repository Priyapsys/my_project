// ============================================================
//  SOLANA ADAPTER — Preserves Existing Solana Devnet Proof Anchoring
// ============================================================
// NOTE: The Solana SPL Memo program is utilized strictly as a
//       Settlement Proof Anchor / proof-of-existence mechanism for
//       batch hashes, NOT for smart contract settlement execution.
// ============================================================

import fs from 'fs';
import {
  Connection,
  Keypair,
  Transaction,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
  PublicKey,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { logger } from '../../utils/logger';
import { SettlementAnchorFailedError } from '../../utils/errors';
import { getAllSettlementBatches } from '../../modules/ledger';
import {
  BlockchainAdapter,
  ChainTxStatusResult,
  NetworkConfigInfo,
  NetworkHealthStatus,
  ProofSubmissionResult,
  ProofVerificationResult,
} from './types';

const EXPLORER_BASE = 'https://explorer.solana.com/tx';
const MEMO_PROGRAM_ID_STR = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

function resolveSolanaNetwork(): string {
  const raw = (process.env.SOLANA_NETWORK || 'devnet').trim().toLowerCase();
  if (raw === 'devnet' || raw === 'testnet' || raw === 'mainnet-beta' || raw === 'mainnet') {
    return raw === 'mainnet' ? 'mainnet-beta' : raw;
  }
  return 'devnet';
}

function initSolanaWallet(): Keypair {
  const secret = process.env.SOLANA_KEYPAIR;
  if (secret) {
    try {
      if (secret.startsWith('[')) {
        return Keypair.fromSecretKey(new Uint8Array(JSON.parse(secret)));
      }
      return Keypair.fromSecretKey(bs58.decode(secret));
    } catch {
      logger.warn('Failed to parse SOLANA_KEYPAIR env var, falling back to wallet path/new keypair.');
    }
  }

  const walletPath = process.env.SOLANA_WALLET_PATH || process.env.SOLANA_KEYPAIR_PATH;
  if (walletPath && fs.existsSync(walletPath)) {
    try {
      const raw = fs.readFileSync(walletPath, 'utf8').trim();
      if (raw.startsWith('[')) {
        return Keypair.fromSecretKey(new Uint8Array(JSON.parse(raw)));
      }
      return Keypair.fromSecretKey(bs58.decode(raw));
    } catch {
      logger.warn(`Failed to load Solana wallet from ${walletPath}, falling back to new keypair.`);
    }
  }

  // Generate a fallback if env var is missing/invalid
  const keypair = Keypair.generate();
  logger.chain(`Generated fallback wallet: ${keypair.publicKey.toBase58()}`);
  return keypair;
}

export class SolanaAdapter implements BlockchainAdapter {
  public readonly chain = 'solana' as const;
  private readonly network: string;
  private readonly rpcUrl: string;
  private readonly connection: Connection;
  private readonly wallet: Keypair;

  constructor() {
    this.network = resolveSolanaNetwork();
    this.rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
    this.connection = new Connection(this.rpcUrl, 'confirmed');
    this.wallet = initSolanaWallet();
  }

  public getExplorerUrl(txHash: string): string {
    const clusterQuery =
      this.network === 'mainnet-beta' ? '' : `?cluster=${encodeURIComponent(this.network)}`;
    return `${EXPLORER_BASE}/${txHash}${clusterQuery}`;
  }

  public getNetworkInfo(): NetworkConfigInfo {
    const hasConfiguredKey = Boolean(
      process.env.SOLANA_KEYPAIR ||
        process.env.SOLANA_WALLET_PATH ||
        process.env.SOLANA_KEYPAIR_PATH
    );
    return {
      chain: 'solana',
      network: this.network,
      rpcUrl: this.rpcUrl,
      accountAddress: this.wallet.publicKey.toBase58(),
      configured: hasConfiguredKey || process.env.NODE_ENV === 'test',
      enabled: true,
    };
  }

  public async checkHealth(): Promise<NetworkHealthStatus> {
    const started = Date.now();
    try {
      const slot = await this.connection.getSlot('confirmed');
      return {
        chain: 'solana',
        network: this.network,
        healthy: true,
        rpcUrl: this.rpcUrl,
        latencyMs: Date.now() - started,
        slotOrLedger: slot,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        chain: 'solana',
        network: this.network,
        healthy: false,
        rpcUrl: this.rpcUrl,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  public async submitProof(batchId: string, batchHash: string): Promise<ProofSubmissionResult> {
    logger.chain(`Preparing to anchor batch on Solana ${this.network}...`);

    if (process.env.NODE_ENV === 'test') {
      const mockSig = `5K1s${batchId.replace(/-/g, '').slice(0, 16)}devnet${Date.now().toString(36)}`;
      const explorerUrl = this.getExplorerUrl(mockSig);
      logger.chain(`[TEST MODE] Batch anchored on-chain`, { batchId, txHash: mockSig, explorerUrl });
      const now = new Date();
      return {
        chain: 'solana',
        network: this.network,
        txHash: mockSig,
        explorerUrl,
        status: 'confirmed',
        submittedAt: now,
        confirmedAt: now,
      };
    }

    const keypair = this.wallet;
    logger.chain(`Using wallet: ${keypair.publicKey.toBase58()}`);

    // ── Step 1: Check balance & conditionally airdrop (devnet/testnet only) ──
    const balance = await this.connection.getBalance(keypair.publicKey);
    const MIN_BALANCE = 0.05 * LAMPORTS_PER_SOL;

    if (balance < MIN_BALANCE && this.network !== 'mainnet-beta') {
      logger.chain(
        `Balance low (${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL). Requesting airdrop...`
      );
      let airdropSuccess = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const airdropSig = await this.connection.requestAirdrop(
            keypair.publicKey,
            LAMPORTS_PER_SOL
          );
          const { blockhash, lastValidBlockHeight } =
            await this.connection.getLatestBlockhash('confirmed');
          await this.connection.confirmTransaction(
            { signature: airdropSig, blockhash, lastValidBlockHeight },
            'confirmed'
          );
          logger.chain(`Airdrop confirmed: ${airdropSig}`);
          airdropSuccess = true;
          break;
        } catch (err: any) {
          logger.warn?.(
            `[BlockchainService] Airdrop attempt ${attempt} failed: ${err.message || err}`
          );
          if (attempt < 3) {
            await new Promise((res) => setTimeout(res, 2000));
          }
        }
      }
      if (!airdropSuccess) {
        logger.warn?.(
          `[BlockchainService] Airdrop failed. Transaction may fail if balance is insufficient.`
        );
      }
    }

    // ── Step 2: Build & send SPL Memo transaction ──────────────
    const MEMO_PROGRAM_ID = new PublicKey(MEMO_PROGRAM_ID_STR);
    const instruction = new TransactionInstruction({
      keys: [{ pubkey: keypair.publicKey, isSigner: true, isWritable: true }],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(batchHash, 'utf8'),
    });

    const MAX_RETRIES = 3;
    let lastError: any = null;
    const submittedAt = new Date();

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const { blockhash, lastValidBlockHeight } =
          await this.connection.getLatestBlockhash('confirmed');
        const tx = new Transaction({
          feePayer: keypair.publicKey,
          blockhash,
          lastValidBlockHeight,
        });
        tx.add(instruction);
        tx.sign(keypair);

        const rawTx = tx.serialize();
        logger.chain(
          `Sending tx for batch ${batchId}, waiting for confirmation (attempt ${attempt})...`
        );
        const signature = await this.connection.sendRawTransaction(rawTx, { skipPreflight: false });

        const confirmation = await this.connection.confirmTransaction(
          { signature, blockhash, lastValidBlockHeight },
          'confirmed'
        );

        if (confirmation.value.err) {
          throw new Error(`Transaction failed: ${JSON.stringify(confirmation.value.err)}`);
        }

        const explorerUrl = this.getExplorerUrl(signature);
        logger.chain(`✅ Batch anchored on-chain`, {
          batchId,
          txHash: signature,
          explorerUrl,
        });

        return {
          chain: 'solana',
          network: this.network,
          txHash: signature,
          explorerUrl,
          status: 'confirmed',
          submittedAt,
          confirmedAt: new Date(),
        };
      } catch (error: any) {
        logger.warn?.(
          `[BlockchainService] Anchor attempt ${attempt} failed: ${error.message || error}`
        );
        lastError = error;
        if (attempt < MAX_RETRIES) {
          await new Promise((res) => setTimeout(res, Math.pow(2, attempt) * 1000));
        }
      }
    }

    throw new SettlementAnchorFailedError(
      `Failed to anchor batch to Solana ${this.network} after ${MAX_RETRIES} attempts. Last error: ${lastError?.message || lastError}`
    );
  }

  public async getTransactionStatus(txHash: string): Promise<ChainTxStatusResult> {
    try {
      const status = await this.connection.getSignatureStatus(txHash);
      if (!status || !status.value) {
        return {
          chain: 'solana',
          network: this.network,
          txHash,
          status: 'pending',
          confirmed: false,
        };
      }
      if (status.value.err) {
        return {
          chain: 'solana',
          network: this.network,
          txHash,
          status: 'failed',
          confirmed: false,
          slotOrLedger: status.value.slot,
          error: JSON.stringify(status.value.err),
        };
      }
      const isConfirmed =
        status.value.confirmationStatus === 'confirmed' ||
        status.value.confirmationStatus === 'finalized';
      return {
        chain: 'solana',
        network: this.network,
        txHash,
        status: isConfirmed ? 'confirmed' : 'pending',
        confirmed: isConfirmed,
        slotOrLedger: status.value.slot,
      };
    } catch (err) {
      return {
        chain: 'solana',
        network: this.network,
        txHash,
        status: 'pending',
        confirmed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async verifyProof(
    batchId: string,
    expectedHash: string,
    explicitTxHash?: string | null
  ): Promise<ProofVerificationResult> {
    let txHash = explicitTxHash ?? null;
    if (!txHash) {
      const batches = await getAllSettlementBatches();
      const batch = batches.find((b) => b.batch_id === batchId);
      txHash = batch?.tx_hash ?? null;
    }

    if (!txHash) {
      throw new Error('Batch not anchored or not found');
    }

    const tx = await this.connection.getTransaction(txHash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) {
      throw new Error('Transaction not found on devnet');
    }

    const explorerUrl = this.getExplorerUrl(txHash);
    const logMessages = tx.meta?.logMessages || [];
    const memoLog = logMessages.find((msg) => msg.includes('Program log: Memo (len'));
    if (memoLog) {
      const match = memoLog.match(/"(.*)"/);
      if (match) {
        const verified = match[1] === expectedHash;
        return {
          chain: 'solana',
          network: this.network,
          batchId,
          expectedHash,
          onChainHash: match[1],
          txHash,
          verified,
          status: verified ? 'confirmed' : 'failed',
          explorerUrl,
          message: verified
            ? 'Batch signature matches on-chain Solana memo.'
            : 'Batch signature mismatch against on-chain Solana memo.',
        };
      }
    }

    const parsedTx = await this.connection.getParsedTransaction(txHash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (!parsedTx) {
      return {
        chain: 'solana',
        network: this.network,
        batchId,
        expectedHash,
        txHash,
        verified: false,
        status: 'failed',
        explorerUrl,
        message: 'Unable to parse Solana transaction.',
      };
    }

    const instructions = parsedTx.transaction.message.instructions;
    for (const ix of instructions) {
      if ('programId' in ix && ix.programId.toBase58() === MEMO_PROGRAM_ID_STR && 'parsed' in ix) {
        if (typeof ix.parsed === 'string') {
          const verified = ix.parsed === expectedHash;
          return {
            chain: 'solana',
            network: this.network,
            batchId,
            expectedHash,
            onChainHash: ix.parsed,
            txHash,
            verified,
            status: verified ? 'confirmed' : 'failed',
            explorerUrl,
            message: verified
              ? 'Batch signature matches on-chain Solana memo.'
              : 'Batch signature mismatch against on-chain Solana memo.',
          };
        }
      }
    }

    return {
      chain: 'solana',
      network: this.network,
      batchId,
      expectedHash,
      txHash,
      verified: false,
      status: 'failed',
      explorerUrl,
      message: 'No Solana Memo instruction found in transaction.',
    };
  }
}
