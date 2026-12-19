// ============================================================
//  MULTI-CHAIN BLOCKCHAIN LAYER — Common Types & Adapter Contract
// ============================================================

export type SupportedChain = 'solana' | 'stellar';

export type SettlementNetworkSelection = SupportedChain | 'both';

export type ChainProofStatus = 'submitted' | 'pending' | 'confirmed' | 'failed';

export interface NetworkConfigInfo {
  chain: SupportedChain;
  network: string;
  rpcUrl: string;
  horizonUrl?: string;
  contractId?: string;
  accountAddress?: string;
  configured: boolean;
  enabled: boolean;
  missingEnvVars?: string[];
}

export interface NetworkHealthStatus {
  chain: SupportedChain;
  network: string;
  healthy: boolean;
  rpcUrl: string;
  latencyMs: number;
  slotOrLedger?: number;
  error?: string;
  checkedAt: string;
}

export interface ProofSubmissionResult {
  chain: SupportedChain;
  network: string;
  txHash: string;
  explorerUrl: string;
  status: ChainProofStatus;
  submittedAt: Date;
  confirmedAt?: Date;
  slotOrLedger?: number;
}

export interface ChainTxStatusResult {
  chain: SupportedChain;
  network: string;
  txHash: string;
  status: ChainProofStatus;
  confirmed: boolean;
  slotOrLedger?: number;
  blockTime?: number | null;
  error?: string;
}

export interface ProofVerificationResult {
  chain: SupportedChain;
  network: string;
  batchId: string;
  expectedHash: string;
  onChainHash?: string;
  txHash: string | null;
  verified: boolean;
  status: ChainProofStatus;
  explorerUrl: string | null;
  message: string;
}

export interface BlockchainAdapter {
  readonly chain: SupportedChain;
  getNetworkInfo(): NetworkConfigInfo;
  submitProof(batchId: string, batchHash: string): Promise<ProofSubmissionResult>;
  getTransactionStatus(txHash: string): Promise<ChainTxStatusResult>;
  verifyProof(
    batchId: string,
    expectedHash: string,
    txHash?: string | null
  ): Promise<ProofVerificationResult>;
  getExplorerUrl(txHash: string): string;
  checkHealth(): Promise<NetworkHealthStatus>;
}
