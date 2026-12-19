// ============================================================
//  STELLAR ADAPTER — Stellar Testnet & Soroban Proof Anchoring
// ============================================================

import {
  Address,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import { logger } from '../../utils/logger';
import { SettlementAnchorFailedError } from '../../utils/errors';
import {
  BlockchainAdapter,
  ChainProofStatus,
  ChainTxStatusResult,
  NetworkConfigInfo,
  NetworkHealthStatus,
  ProofSubmissionResult,
  ProofVerificationResult,
} from './types';

const DEFAULT_TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const DEFAULT_TESTNET_HORIZON = 'https://horizon-testnet.stellar.org';
const DEFAULT_FUTURENET_RPC = 'https://rpc-futurenet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

interface ResolvedStellarConfig {
  network: string;
  rpcUrl: string;
  horizonUrl?: string;
  networkPassphrase: string;
  contractId: string;
  secretKey: string;
  configErrors: string[];
  missingEnvVars: string[];
}

function resolveStellarConfig(): ResolvedStellarConfig {
  const rawNetwork = (process.env.STELLAR_NETWORK || 'testnet').trim().toLowerCase();
  const configErrors: string[] = [];
  const missingEnvVars: string[] = [];

  let network = rawNetwork;
  let defaultRpc = '';
  let defaultPassphrase = '';
  let defaultHorizon: string | undefined;

  if (rawNetwork === 'testnet') {
    defaultRpc = DEFAULT_TESTNET_RPC;
    defaultPassphrase = Networks.TESTNET;
    defaultHorizon = DEFAULT_TESTNET_HORIZON;
  } else if (rawNetwork === 'futurenet') {
    defaultRpc = DEFAULT_FUTURENET_RPC;
    defaultPassphrase = Networks.FUTURENET;
  } else if (rawNetwork === 'mainnet' || rawNetwork === 'public') {
    network = 'mainnet';
    defaultPassphrase = Networks.PUBLIC;
    if (!process.env.STELLAR_RPC_URL) {
      missingEnvVars.push('STELLAR_RPC_URL');
      configErrors.push('STELLAR_RPC_URL is required when STELLAR_NETWORK=mainnet.');
    }
  } else {
    configErrors.push(
      `Invalid STELLAR_NETWORK '${rawNetwork}'. Supported values: testnet, futurenet, mainnet.`
    );
  }

  const rpcUrl = (process.env.STELLAR_RPC_URL || defaultRpc).trim();
  const horizonUrl = (process.env.STELLAR_HORIZON_URL || defaultHorizon || '').trim() || undefined;
  const networkPassphrase = (
    process.env.STELLAR_NETWORK_PASSPHRASE || defaultPassphrase
  ).trim();
  const contractId = (process.env.STELLAR_CONTRACT_ID || '').trim();
  const secretKey = (process.env.STELLAR_SECRET_KEY || '').trim();

  if (!rpcUrl) {
    missingEnvVars.push('STELLAR_RPC_URL');
    configErrors.push('STELLAR_RPC_URL is not set.');
  }
  if (!networkPassphrase) {
    missingEnvVars.push('STELLAR_NETWORK_PASSPHRASE');
    configErrors.push('STELLAR_NETWORK_PASSPHRASE is not set.');
  }
  if (network === 'mainnet' && networkPassphrase && networkPassphrase !== Networks.PUBLIC) {
    configErrors.push('STELLAR_NETWORK=mainnet must use the Mainnet network passphrase.');
  }
  if (network === 'testnet' && networkPassphrase && networkPassphrase !== Networks.TESTNET) {
    configErrors.push('STELLAR_NETWORK=testnet must use the Testnet network passphrase.');
  }

  if (!secretKey) {
    missingEnvVars.push('STELLAR_SECRET_KEY');
  } else if (!StrKey.isValidEd25519SecretSeed(secretKey)) {
    configErrors.push('STELLAR_SECRET_KEY is not a valid Stellar Ed25519 secret seed (S...).');
  }

  if (!contractId) {
    missingEnvVars.push('STELLAR_CONTRACT_ID');
  } else if (!StrKey.isValidContract(contractId)) {
    configErrors.push('STELLAR_CONTRACT_ID is not a valid Soroban contract ID (C...).');
  }

  return {
    network,
    rpcUrl,
    horizonUrl,
    networkPassphrase,
    contractId,
    secretKey,
    configErrors,
    missingEnvVars,
  };
}

function isNonRetryableStellarError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('alreadyexists') ||
    lower.includes('error(contract, #2)') ||
    lower.includes('duplicate') ||
    lower.includes('unauthorized') ||
    lower.includes('error(contract, #3)') ||
    lower.includes('invalid') ||
    lower.includes('not configured') ||
    lower.includes('insufficient balance')
  );
}

export class StellarAdapter implements BlockchainAdapter {
  public readonly chain = 'stellar' as const;

  private getConfig(): ResolvedStellarConfig {
    return resolveStellarConfig();
  }

  private createRpcServer(rpcUrl: string): rpc.Server {
    const allowHttp = rpcUrl.startsWith('http://');
    return new rpc.Server(rpcUrl, { allowHttp, timeout: 15000 });
  }

  private getKeypair(cfg: ResolvedStellarConfig): Keypair {
    if (!cfg.secretKey) {
      throw new SettlementAnchorFailedError(
        'Stellar configuration incomplete: STELLAR_SECRET_KEY is not set.'
      );
    }
    if (!StrKey.isValidEd25519SecretSeed(cfg.secretKey)) {
      throw new SettlementAnchorFailedError(
        'Stellar configuration invalid: STELLAR_SECRET_KEY must be a valid S... secret seed.'
      );
    }
    return Keypair.fromSecret(cfg.secretKey);
  }

  public validateConfiguration(requireWriteCreds = true): ResolvedStellarConfig {
    const cfg = this.getConfig();
    if (cfg.configErrors.length > 0) {
      throw new SettlementAnchorFailedError(
        `Invalid Stellar configuration: ${cfg.configErrors.join(' ')}`
      );
    }
    if (requireWriteCreds && cfg.missingEnvVars.length > 0) {
      throw new SettlementAnchorFailedError(
        `Missing Stellar configuration environment variable(s): ${cfg.missingEnvVars.join(', ')}`
      );
    }
    return cfg;
  }

  public getExplorerUrl(txHash: string): string {
    const cfg = this.getConfig();
    const segment =
      cfg.network === 'mainnet'
        ? 'public'
        : cfg.network === 'futurenet'
        ? 'futurenet'
        : 'testnet';
    return `https://stellar.expert/explorer/${segment}/tx/${txHash}`;
  }

  public getNetworkInfo(): NetworkConfigInfo {
    const cfg = this.getConfig();
    let accountAddress: string | undefined;
    if (cfg.secretKey && StrKey.isValidEd25519SecretSeed(cfg.secretKey)) {
      try {
        accountAddress = Keypair.fromSecret(cfg.secretKey).publicKey();
      } catch {
        accountAddress = undefined;
      }
    }

    const configured =
      cfg.configErrors.length === 0 &&
      Boolean(cfg.rpcUrl && cfg.networkPassphrase && cfg.contractId && cfg.secretKey);

    return {
      chain: 'stellar',
      network: cfg.network,
      rpcUrl: cfg.rpcUrl,
      horizonUrl: cfg.horizonUrl,
      contractId: cfg.contractId || undefined,
      accountAddress,
      configured,
      enabled: true,
      missingEnvVars: cfg.missingEnvVars.length > 0 ? cfg.missingEnvVars : undefined,
    };
  }

  public async checkHealth(): Promise<NetworkHealthStatus> {
    const cfg = this.getConfig();
    const started = Date.now();
    if (!cfg.rpcUrl) {
      return {
        chain: 'stellar',
        network: cfg.network,
        healthy: false,
        rpcUrl: cfg.rpcUrl,
        latencyMs: 0,
        error: 'STELLAR_RPC_URL is not configured',
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const server = this.createRpcServer(cfg.rpcUrl);
      const health = await server.getHealth();
      return {
        chain: 'stellar',
        network: cfg.network,
        healthy: health.status === 'healthy',
        rpcUrl: cfg.rpcUrl,
        latencyMs: Date.now() - started,
        slotOrLedger: health.latestLedger,
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        chain: 'stellar',
        network: cfg.network,
        healthy: false,
        rpcUrl: cfg.rpcUrl,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  public async fundTestnetAccountIfNeeded(publicKey: string): Promise<void> {
    const cfg = this.getConfig();
    if (cfg.network !== 'testnet') {
      throw new SettlementAnchorFailedError(
        `Account ${publicKey} is unfunded or low on ${cfg.network}; Friendbot funding is restricted to Stellar Testnet.`
      );
    }

    const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`);
    if (!res.ok) {
      const text = await res.text();
      throw new SettlementAnchorFailedError(
        `Stellar Testnet Friendbot funding failed (${res.status}): ${text}`
      );
    }
    logger.chain(`Funded Stellar Testnet account via Friendbot: ${publicKey}`);
  }

  private async loadSourceAccount(cfg: ResolvedStellarConfig, server: rpc.Server, publicKey: string) {
    try {
      return await server.getAccount(publicKey);
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cfg.network === 'testnet' && msg.toLowerCase().includes('not found')) {
        logger.chain(`Stellar Testnet account ${publicKey} not found; requesting Friendbot funding...`);
        await this.fundTestnetAccountIfNeeded(publicKey);
        return await server.getAccount(publicKey);
      }
      throw new SettlementAnchorFailedError(`Failed to load Stellar account ${publicKey}: ${msg}`);
    }
  }

  private async assertSufficientBalance(cfg: ResolvedStellarConfig, publicKey: string): Promise<void> {
    if (!cfg.horizonUrl) return;
    try {
      const horizon = new Horizon.Server(cfg.horizonUrl);
      const acct = await horizon.loadAccount(publicKey);
      const native = acct.balances.find((b) => b.asset_type === 'native');
      const xlm = native ? Number(native.balance) : 0;
      if (xlm < 2) {
        if (cfg.network === 'testnet') {
          await this.fundTestnetAccountIfNeeded(publicKey);
          return;
        }
        throw new SettlementAnchorFailedError(
          `Insufficient balance on Stellar ${cfg.network} account ${publicKey}: ${xlm} XLM`
        );
      }
    } catch (err) {
      if (err instanceof SettlementAnchorFailedError) throw err;
      // Do not fail hard if Horizon is unreachable while Soroban RPC works; Soroban prepare/send checks fees.
      logger.warn('Horizon balance check skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async pollTransactionConfirmation(
    server: rpc.Server,
    txHash: string,
    maxAttempts = 15,
    intervalMs = 2000
  ): Promise<{ status: ChainProofStatus; ledger?: number; error?: string }> {
    for (let i = 0; i < maxAttempts; i++) {
      const txResp = await server.getTransaction(txHash);
      if (txResp.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { status: 'confirmed', ledger: txResp.ledger };
      }
      if (txResp.status === rpc.Api.GetTransactionStatus.FAILED) {
        return {
          status: 'failed',
          ledger: txResp.ledger,
          error: `Stellar transaction ${txHash} failed on-chain`,
        };
      }
      if (i < maxAttempts - 1) {
        await new Promise((res) => setTimeout(res, intervalMs));
      }
    }
    // Still NOT_FOUND after polling window — remain 'pending', never falsely mark 'confirmed'.
    return { status: 'pending' };
  }

  public async submitProof(batchId: string, batchHash: string): Promise<ProofSubmissionResult> {
    const cfg = this.getConfig();
    logger.chain(`Preparing to anchor batch on Stellar ${cfg.network}...`);

    if (process.env.NODE_ENV === 'test' && process.env.STELLAR_LIVE_TEST !== 'true') {
      const mockSig = `stellar_test_${batchId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 18)}_${Date.now().toString(36)}`;
      const explorerUrl = this.getExplorerUrl(mockSig);
      logger.chain(`[TEST MODE] Stellar batch anchored on-chain`, {
        batchId,
        txHash: mockSig,
        explorerUrl,
      });
      const now = new Date();
      return {
        chain: 'stellar',
        network: cfg.network,
        txHash: mockSig,
        explorerUrl,
        status: 'confirmed',
        submittedAt: now,
        confirmedAt: now,
      };
    }

    this.validateConfiguration(true);
    const keypair = this.getKeypair(cfg);
    const publicKey = keypair.publicKey();
    const server = this.createRpcServer(cfg.rpcUrl);
    const contract = new Contract(cfg.contractId);

    await this.assertSufficientBalance(cfg, publicKey);

    const MAX_RETRIES = 3;
    let lastError: unknown = null;
    const submittedAt = new Date();

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const account = await this.loadSourceAccount(cfg, server, publicKey);
        const builtTx = new TransactionBuilder(account, {
          fee: BASE_FEE,
          networkPassphrase: cfg.networkPassphrase,
        })
          .addOperation(
            contract.call(
              'record_settlement',
              new Address(publicKey).toScVal(),
              nativeToScVal(batchId, { type: 'string' }),
              nativeToScVal(batchHash, { type: 'string' })
            )
          )
          .setTimeout(30)
          .build();

        const preparedTx = await server.prepareTransaction(builtTx);
        preparedTx.sign(keypair);

        logger.chain(
          `Sending Soroban tx for batch ${batchId}, waiting for confirmation (attempt ${attempt})...`
        );
        const sendResponse = await server.sendTransaction(preparedTx);

        if (sendResponse.status === 'ERROR') {
          throw new SettlementAnchorFailedError(
            `Stellar sendTransaction returned ERROR for hash ${sendResponse.hash}`
          );
        }

        if (sendResponse.status === 'TRY_AGAIN_LATER') {
          throw new Error(`Stellar RPC busy (TRY_AGAIN_LATER) for batch ${batchId}`);
        }

        const txHash = sendResponse.hash;
        const explorerUrl = this.getExplorerUrl(txHash);
        const polled = await this.pollTransactionConfirmation(server, txHash);

        if (polled.status === 'failed') {
          throw new SettlementAnchorFailedError(
            polled.error || `Stellar transaction ${txHash} failed on-chain`
          );
        }

        if (polled.status === 'confirmed') {
          logger.chain(`✅ Batch anchored on Stellar ${cfg.network}`, {
            batchId,
            txHash,
            ledger: polled.ledger,
            explorerUrl,
          });
          return {
            chain: 'stellar',
            network: cfg.network,
            txHash,
            explorerUrl,
            status: 'confirmed',
            submittedAt,
            confirmedAt: new Date(),
            slotOrLedger: polled.ledger,
          };
        }

        logger.warn(`Stellar transaction ${txHash} submitted but confirmation pending`, {
          batchId,
          txHash,
        });
        return {
          chain: 'stellar',
          network: cfg.network,
          txHash,
          explorerUrl,
          status: 'pending',
          submittedAt,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[StellarAdapter] Anchor attempt ${attempt} failed: ${msg}`);
        lastError = err;
        if (isNonRetryableStellarError(msg) || attempt >= MAX_RETRIES) {
          break;
        }
        await new Promise((res) => setTimeout(res, Math.pow(2, attempt) * 1000));
      }
    }

    const lastMessage = lastError instanceof Error ? lastError.message : String(lastError);
    throw new SettlementAnchorFailedError(
      `Failed to anchor batch to Stellar ${cfg.network} after ${MAX_RETRIES} attempts. Last error: ${lastMessage}`
    );
  }

  public async getTransactionStatus(txHash: string): Promise<ChainTxStatusResult> {
    const cfg = this.getConfig();
    if (process.env.NODE_ENV === 'test' && txHash.startsWith('stellar_test_')) {
      return {
        chain: 'stellar',
        network: cfg.network,
        txHash,
        status: 'confirmed',
        confirmed: true,
      };
    }

    try {
      const server = this.createRpcServer(cfg.rpcUrl);
      const txResp = await server.getTransaction(txHash);
      if (txResp.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          chain: 'stellar',
          network: cfg.network,
          txHash,
          status: 'confirmed',
          confirmed: true,
          slotOrLedger: txResp.ledger,
          blockTime: txResp.createdAt,
        };
      }
      if (txResp.status === rpc.Api.GetTransactionStatus.FAILED) {
        return {
          chain: 'stellar',
          network: cfg.network,
          txHash,
          status: 'failed',
          confirmed: false,
          slotOrLedger: txResp.ledger,
          blockTime: txResp.createdAt,
          error: 'Transaction failed on Stellar network',
        };
      }
      return {
        chain: 'stellar',
        network: cfg.network,
        txHash,
        status: 'pending',
        confirmed: false,
      };
    } catch (err) {
      return {
        chain: 'stellar',
        network: cfg.network,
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
    const cfg = this.validateConfiguration(false);
    const txHash = explicitTxHash ?? null;
    const explorerUrl = txHash ? this.getExplorerUrl(txHash) : null;

    if (process.env.NODE_ENV === 'test' && process.env.STELLAR_LIVE_TEST !== 'true' && txHash?.startsWith('stellar_test_')) {
      return {
        chain: 'stellar',
        network: cfg.network,
        batchId,
        expectedHash,
        onChainHash: expectedHash,
        txHash,
        verified: true,
        status: 'confirmed',
        explorerUrl,
        message: '[TEST MODE] Stellar proof verification simulated.',
      };
    }

    if (!cfg.contractId) {
      throw new SettlementAnchorFailedError(
        'STELLAR_CONTRACT_ID is required to verify proof against Soroban contract.'
      );
    }

    // 1. If txHash was recorded, confirm the transaction actually succeeded on Stellar
    if (txHash) {
      const txStatus = await this.getTransactionStatus(txHash);
      if (txStatus.status === 'pending') {
        return {
          chain: 'stellar',
          network: cfg.network,
          batchId,
          expectedHash,
          txHash,
          verified: false,
          status: 'pending',
          explorerUrl,
          message: 'Stellar transaction is still pending confirmation.',
        };
      }
      if (txStatus.status === 'failed') {
        return {
          chain: 'stellar',
          network: cfg.network,
          batchId,
          expectedHash,
          txHash,
          verified: false,
          status: 'failed',
          explorerUrl,
          message: txStatus.error || 'Stellar transaction failed on-chain.',
        };
      }
    }

    // 2. Query Soroban contract state via read-only simulation
    const server = this.createRpcServer(cfg.rpcUrl);
    const contract = new Contract(cfg.contractId);

    // Use configured account if present, otherwise a deterministic valid read-only account
    const sourcePublicKey =
      cfg.secretKey && StrKey.isValidEd25519SecretSeed(cfg.secretKey)
        ? Keypair.fromSecret(cfg.secretKey).publicKey()
        : Keypair.random().publicKey();

    let sourceAccount;
    try {
      sourceAccount = await server.getAccount(sourcePublicKey);
    } catch {
      // Simulation does not consume sequence/fees on read-only calls if account isn't loaded from network
      const { Account } = await import('@stellar/stellar-sdk');
      sourceAccount = new Account(sourcePublicKey, '0');
    }

    const simTx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: cfg.networkPassphrase,
    })
      .addOperation(contract.call('get_settlement', nativeToScVal(batchId, { type: 'string' })))
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(simTx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new SettlementAnchorFailedError(`Soroban verification simulation failed: ${sim.error}`);
    }

    const retval = sim.result?.retval;
    if (!retval) {
      return {
        chain: 'stellar',
        network: cfg.network,
        batchId,
        expectedHash,
        txHash,
        verified: false,
        status: 'failed',
        explorerUrl,
        message: 'No settlement record found in Soroban contract.',
      };
    }

    const decoded = scValToNative(retval);
    if (!decoded) {
      return {
        chain: 'stellar',
        network: cfg.network,
        batchId,
        expectedHash,
        txHash,
        verified: false,
        status: 'failed',
        explorerUrl,
        message: 'Batch ID is not recorded on Soroban contract.',
      };
    }

    const onChainHash = String(decoded.batch_hash ?? '');
    const verified = onChainHash === expectedHash;

    return {
      chain: 'stellar',
      network: cfg.network,
      batchId,
      expectedHash,
      onChainHash,
      txHash,
      verified,
      status: verified ? 'confirmed' : 'failed',
      explorerUrl,
      message: verified
        ? 'Batch hash matches Soroban contract proof record.'
        : 'Batch hash mismatch against Soroban contract proof record.',
    };
  }
}
