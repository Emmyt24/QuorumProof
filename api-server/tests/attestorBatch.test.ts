import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import attestorRouter from '../src/routes/attestor.js';
import * as soroban from '../src/soroban.js';
import { metricsStore } from '../src/services/metrics.js';

const ATTESTOR = Keypair.random().publicKey();

vi.mock('../src/soroban.js', () => ({
  prepareCalls: vi.fn(async () => ({
    transaction_xdr: 'prepared-xdr',
    network_passphrase: 'Test SDF Network ; September 2015',
  })),
  simulateCall: vi.fn(),
  u64Val: (n: number | bigint) => n,
  addressVal: (address: string) => address,
}));

describe('POST /api/attestor/batch-attest', () => {
  const mockPrepareCalls = vi.mocked(soroban.prepareCalls);
  const mockSimulateCall = vi.mocked(soroban.simulateCall);
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/attestor', attestorRouter);
  });

  it('returns wallet-signable attestations without claiming they were recorded', async () => {
    const recordEvent = vi.spyOn(metricsStore, 'recordEvent');
    const res = await request(app).post('/api/attestor/batch-attest').send({
      attestor: ATTESTOR,
      credential_ids: ['12', '13'],
      slice_id: '4',
    });

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      total: 2,
      succeeded: 0,
      failed: 0,
      pending: 2,
      transaction_xdr: 'prepared-xdr',
    });
    expect(res.body.results).toEqual([
      { credential_id: '12', status: 'pending_signature' },
      { credential_id: '13', status: 'pending_signature' },
    ]);
    expect(mockPrepareCalls).toHaveBeenCalledWith(ATTESTOR, [
      { method: 'attest_credential', args: [12n, 4n, ATTESTOR] },
      { method: 'attest_credential', args: [13n, 4n, ATTESTOR] },
    ]);
    expect(mockSimulateCall).not.toHaveBeenCalledWith('attest_credential', expect.anything());
    expect(recordEvent).not.toHaveBeenCalled();
    recordEvent.mockRestore();
  });

  it('rejects invalid credential identifiers before preparing a transaction', async () => {
    const res = await request(app).post('/api/attestor/batch-attest').send({
      attestor: ATTESTOR,
      credential_ids: ['not-an-id'],
      slice_id: '4',
    });

    expect(res.status).toBe(400);
    expect(mockPrepareCalls).not.toHaveBeenCalled();
  });

  describe('attestor address validation (#2116)', () => {
    it.each([
      ['GATTESTOR (too short, not a real key)', 'GATTESTOR'],
      ['a secret seed instead of a public key', Keypair.random().secret()],
      ['a G-prefixed string with a bad checksum', 'G' + 'A'.repeat(55)],
      ['an empty string', ''],
      ['a non-string', 12345],
      ['an address with surrounding whitespace', ` ${ATTESTOR} `],
    ])('rejects attestor that is %s', async (_label, attestor) => {
      const res = await request(app).post('/api/attestor/batch-attest').send({
        attestor,
        credential_ids: ['1'],
        slice_id: '4',
      });

      expect(res.status).toBe(400);
      expect(mockPrepareCalls).not.toHaveBeenCalled();
    });
  });

  describe('credential ID validation (#2116)', () => {
    it.each([
      ['a negative string', '-1'],
      ['zero', '0'],
      ['a leading-zero string', '012'],
      ['a non-numeric string', 'abc'],
      ['a decimal string', '1.5'],
      ['a string with trailing text', '12abc'],
      ['a hex string', '0x1f'],
      ['an empty string', ''],
      ['a JavaScript number', 12],
      ['a negative number', -3],
      ['a value above u64 max', '18446744073709551616'],
    ])('rejects credential ID that is %s', async (_label, id) => {
      const res = await request(app).post('/api/attestor/batch-attest').send({
        attestor: ATTESTOR,
        credential_ids: [id],
        slice_id: '4',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/credential_ids\[0\]/);
      expect(mockPrepareCalls).not.toHaveBeenCalled();
    });

    it('rejects a mixed array and reports the index of the first invalid ID', async () => {
      const res = await request(app).post('/api/attestor/batch-attest').send({
        attestor: ATTESTOR,
        credential_ids: ['5', '6', '-7', '8'],
        slice_id: '4',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/credential_ids\[2\]/);
      expect(mockPrepareCalls).not.toHaveBeenCalled();
    });

    it('accepts the largest u64 credential ID', async () => {
      const res = await request(app).post('/api/attestor/batch-attest').send({
        attestor: ATTESTOR,
        credential_ids: ['18446744073709551615'],
        slice_id: '4',
      });

      expect(res.status).toBe(202);
      expect(mockPrepareCalls).toHaveBeenCalledWith(ATTESTOR, [
        { method: 'attest_credential', args: [18446744073709551615n, 4n, ATTESTOR] },
      ]);
    });
  });
});
