import { StellarAdapter } from '../../src/services/blockchain/stellarAdapter';
import { SettlementAnchorFailedError } from '../../src/utils/errors';

describe('StellarAdapter Unit Tests', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('defaults to Stellar Testnet and generates Testnet explorer URLs', () => {
    delete process.env.STELLAR_NETWORK;
    delete process.env.STELLAR_RPC_URL;
    delete process.env.STELLAR_NETWORK_PASSPHRASE;
    delete process.env.STELLAR_CONTRACT_ID;
    delete process.env.STELLAR_SECRET_KEY;

    const adapter = new StellarAdapter();
    const info = adapter.getNetworkInfo();

    expect(info.chain).toBe('stellar');
    expect(info.network).toBe('testnet');
    expect(info.rpcUrl).toBe('https://soroban-testnet.stellar.org');
    expect(info.configured).toBe(false);
    expect(info.missingEnvVars).toEqual(
      expect.arrayContaining(['STELLAR_CONTRACT_ID', 'STELLAR_SECRET_KEY'])
    );
    expect(adapter.getExplorerUrl('abc123')).toBe(
      'https://stellar.expert/explorer/testnet/tx/abc123'
    );
  });

  it('rejects invalid STELLAR_NETWORK, STELLAR_SECRET_KEY, and STELLAR_CONTRACT_ID', () => {
    process.env.STELLAR_NETWORK = 'invalidnet';
    process.env.STELLAR_SECRET_KEY = 'NOT_A_SECRET';
    process.env.STELLAR_CONTRACT_ID = 'NOT_A_CONTRACT';

    const adapter = new StellarAdapter();
    expect(() => adapter.validateConfiguration(true)).toThrow(SettlementAnchorFailedError);
    expect(() => adapter.validateConfiguration(true)).toThrow(/Invalid Stellar configuration/);
  });

  it('requires STELLAR_RPC_URL when STELLAR_NETWORK=mainnet without silent fallback', () => {
    process.env.STELLAR_NETWORK = 'mainnet';
    delete process.env.STELLAR_RPC_URL;
    process.env.STELLAR_NETWORK_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

    const adapter = new StellarAdapter();
    expect(() => adapter.validateConfiguration(true)).toThrow(SettlementAnchorFailedError);
    expect(() => adapter.validateConfiguration(true)).toThrow(/STELLAR_RPC_URL is required/);
  });

  it('rejects mismatched network passphrase for testnet', () => {
    process.env.STELLAR_NETWORK = 'testnet';
    process.env.STELLAR_NETWORK_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

    const adapter = new StellarAdapter();
    expect(() => adapter.validateConfiguration(false)).toThrow(
      /STELLAR_NETWORK=testnet must use the Testnet network passphrase/
    );
  });

  it('returns healthy=false on RPC health check failure instead of throwing', async () => {
    process.env.STELLAR_RPC_URL = 'http://127.0.0.1:1';
    const adapter = new StellarAdapter();
    const health = await adapter.checkHealth();

    expect(health.chain).toBe('stellar');
    expect(health.healthy).toBe(false);
    expect(health.error).toBeTruthy();
  });

  it('handles RPC failures with retries in live submitProof path and throws SettlementAnchorFailedError', async () => {
    const { Keypair } = require('@stellar/stellar-sdk');
    const kp = Keypair.random();

    process.env.NODE_ENV = 'development';
    process.env.STELLAR_NETWORK = 'testnet';
    process.env.STELLAR_RPC_URL = 'http://127.0.0.1:1';
    process.env.STELLAR_HORIZON_URL = 'http://127.0.0.1:1';
    process.env.STELLAR_NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
    process.env.STELLAR_SECRET_KEY = kp.secret();
    // Valid C... contract strkey (deterministic test contract ID)
    process.env.STELLAR_CONTRACT_ID = 'CDI2HUOTIUC6AZVPFWYGCNAPFYHW53OHGCSMPJVLGWG5BW4LLKDEXODX';

    const adapter = new StellarAdapter();
    jest.spyOn(adapter as any, 'assertSufficientBalance').mockResolvedValue(undefined);
    const loadSpy = jest
      .spyOn(adapter as any, 'loadSourceAccount')
      .mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(adapter.submitProof('BATCH-RETRY-1', 'a'.repeat(64))).rejects.toThrow(
      SettlementAnchorFailedError
    );
    expect(loadSpy).toHaveBeenCalledTimes(3);
  }, 20000);
});
