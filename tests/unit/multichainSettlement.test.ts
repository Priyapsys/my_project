import request from 'supertest';
import app from '../../src/server';
import { initDatabase, closeDatabase, getDb } from '../../src/db/connection';
import { ensureUser } from '../../src/modules/users';
import { seedKyc } from '../../src/middleware/kyc';
import { setBalance, getSettlementProofsByBatchId } from '../../src/modules/ledger';
import { seedReserves } from '../../src/modules/treasury';
import { issueToken } from '../../src/middleware/auth';
import * as blockchainService from '../../src/services/blockchainService';
import { SettlementAnchorFailedError } from '../../src/utils/errors';

describe('Multi-Chain Settlement & API Tests', () => {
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

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists supported networks and health endpoints', async () => {
    const netRes = await request(app)
      .get('/api/settlement/networks')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(netRes.status).toBe(200);
    expect(netRes.body.data.defaultNetwork).toBe('solana');
    expect(netRes.body.data.supportedSelections).toEqual(['solana', 'stellar', 'both']);
    expect(netRes.body.data.networks.map((n: any) => n.chain)).toEqual(
      expect.arrayContaining(['solana', 'stellar'])
    );
  });

  it('rejects invalid network selection on POST /api/settlement/run', async () => {
    const res = await request(app)
      .post('/api/settlement/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-invalid-${Date.now()}`)
      .send({ network: 'ethereum' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION');
  });

  it('executes settlement on stellar and both networks reusing the same batchHash', async () => {
    // Seed a transfer into queue
    const tx1 = await request(app)
      .post('/api/transfer')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-tx1-${Date.now()}`)
      .send({
        senderId: 'alice',
        receiverId: 'bob',
        amount: '25',
        sourceCurrency: 'USD',
        destCurrency: 'USD',
      });
    expect(tx1.status).toBe(200);

    // Run on Stellar (test mode)
    const settleStellar = await request(app)
      .post('/api/settlement/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-settle-stellar-${Date.now()}`)
      .send({ network: 'stellar' });

    expect(settleStellar.status).toBe(200);
    expect(settleStellar.body.data.selectedNetwork).toBe('stellar');
    expect(settleStellar.body.data.status).toBe('VERIFIED');
    expect(settleStellar.body.data.explorerUrl).toContain('stellar.expert/explorer/');

    const stellarBatchId = settleStellar.body.data.batchId;
    const verifyStellar = await request(app)
      .get(`/api/settlement/${stellarBatchId}/verify?network=stellar`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(verifyStellar.status).toBe(200);
    expect(verifyStellar.body.data.verified).toBe(true);

    // Seed another transfer and run on BOTH networks
    const tx2 = await request(app)
      .post('/api/transfer')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-tx2-${Date.now()}`)
      .send({
        senderId: 'alice',
        receiverId: 'bob',
        amount: '30',
        sourceCurrency: 'USD',
        destCurrency: 'USD',
      });
    expect(tx2.status).toBe(200);

    const submitSpy = jest.spyOn(blockchainService, 'submitBatchProof');
    const settleBoth = await request(app)
      .post('/api/settlement/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-settle-both-${Date.now()}`)
      .send({ network: 'both' });

    expect(settleBoth.status).toBe(200);
    expect(settleBoth.body.data.selectedNetwork).toBe('both');
    expect(settleBoth.body.data.proofs).toHaveLength(2);

    // Verify identical batchHash was passed to both chains
    expect(submitSpy).toHaveBeenCalledTimes(2);
    const solanaCall = submitSpy.mock.calls.find((c) => c[0] === 'solana');
    const stellarCall = submitSpy.mock.calls.find((c) => c[0] === 'stellar');
    expect(solanaCall?.[2]).toBe(stellarCall?.[2]);
    expect(solanaCall?.[2]).toBe(settleBoth.body.data.batchHash);
  });

  it('preserves confirmed Solana proof if Stellar submission fails in both mode', async () => {
    const tx = await request(app)
      .post('/api/transfer')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-partial-${Date.now()}`)
      .send({
        senderId: 'alice',
        receiverId: 'bob',
        amount: '15',
        sourceCurrency: 'USD',
        destCurrency: 'USD',
      });
    expect(tx.status).toBe(200);

    const origSubmit = blockchainService.submitBatchProof;
    jest
      .spyOn(blockchainService, 'submitBatchProof')
      .mockImplementation(async (chain, batchId, batchHash) => {
        if (chain === 'stellar') {
          throw new SettlementAnchorFailedError('Simulated Stellar RPC failure');
        }
        return origSubmit(chain, batchId, batchHash);
      });

    const res = await request(app)
      .post('/api/settlement/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', `mc-partial-run-${Date.now()}`)
      .send({ network: 'both' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PARTIAL_FAILURE');
    expect(res.body.data.partialFailure).toBe(true);

    const proofs = await getSettlementProofsByBatchId(res.body.data.batchId);
    const solanaProof = proofs.find((p) => p.chain === 'solana');
    const stellarProof = proofs.find((p) => p.chain === 'stellar');
    expect(solanaProof?.status).toBe('confirmed');
    expect(stellarProof?.status).toBe('failed');
    expect(stellarProof?.error_details).toContain('Simulated Stellar RPC failure');
  });
});
