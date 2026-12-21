/**
 * Tests for typed verify_proof_batch simulation parsing — issue #2120.
 *
 * A malformed simulation response must fail closed: every proof in the group
 * is reported invalid with an error, never silently treated as valid.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// verification.ts loads soroban.ts and db.ts at import time; stub them so the
// unit under test does not need a live Soroban RPC or database.
vi.mock('../src/soroban.js', () => ({
  simulateCall: vi.fn(),
  u64Val: vi.fn((n: number) => ({ u64: n })),
}));
vi.mock('../src/db.js', () => ({ getPool: vi.fn() }));

import {
  parseVerifyProofBatchResponse,
  verifyProofBatch,
  type SorobanClient,
} from '../src/routes/verification.js';

const proofs = [
  { credentialId: 1, proof: 'p1' },
  { credentialId: 2, proof: 'p2' },
  { credentialId: 3, proof: 'p3' },
];

function makeClient(simulateCall: SorobanClient['simulateCall']): SorobanClient {
  return {
    simulateCall,
    u64Val: (n: number | bigint) => ({ u64: n }) as any,
  };
}

describe('parseVerifyProofBatchResponse', () => {
  it('returns the flags for a well-formed response', () => {
    expect(parseVerifyProofBatchResponse({ results: [true, false, true] }, 3)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('returns null for null, primitives and missing results', () => {
    expect(parseVerifyProofBatchResponse(null, 1)).toBeNull();
    expect(parseVerifyProofBatchResponse(true, 1)).toBeNull();
    expect(parseVerifyProofBatchResponse({}, 1)).toBeNull();
    expect(parseVerifyProofBatchResponse({ results: 'yes' }, 1)).toBeNull();
  });

  it('returns null when the length does not match the batch', () => {
    expect(parseVerifyProofBatchResponse({ results: [true] }, 2)).toBeNull();
    expect(parseVerifyProofBatchResponse({ results: [true, true, true] }, 2)).toBeNull();
  });

  it('returns null when any entry is not a boolean', () => {
    expect(parseVerifyProofBatchResponse({ results: [true, 1] }, 2)).toBeNull();
    expect(parseVerifyProofBatchResponse({ results: [true, null] }, 2)).toBeNull();
  });
});

describe('verifyProofBatch — malformed simulation responses', () => {
  let simulateCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    simulateCall = vi.fn();
  });

  it('marks every proof valid when the response is well formed', async () => {
    simulateCall.mockResolvedValue({ results: [true, false, true] });
    const out = await verifyProofBatch(makeClient(simulateCall), proofs);
    expect(out.map((r) => r.valid)).toEqual([true, false, true]);
    expect(out.every((r) => r.error === undefined)).toBe(true);
  });

  it('fails closed when results is missing (previously marked all valid)', async () => {
    simulateCall.mockResolvedValue({});
    const out = await verifyProofBatch(makeClient(simulateCall), proofs);
    expect(out.map((r) => r.valid)).toEqual([false, false, false]);
    expect(out.every((r) => r.error === 'malformed verify_proof_batch simulation response')).toBe(true);
  });

  it('fails closed when the result array is shorter than the batch', async () => {
    simulateCall.mockResolvedValue({ results: [true] });
    const out = await verifyProofBatch(makeClient(simulateCall), proofs);
    expect(out.map((r) => r.valid)).toEqual([false, false, false]);
  });

  it('fails closed when entries are not booleans', async () => {
    simulateCall.mockResolvedValue({ results: ['true', 'true', 'true'] });
    const out = await verifyProofBatch(makeClient(simulateCall), proofs);
    expect(out.every((r) => r.valid === false)).toBe(true);
  });

  it('reports a simulation rejection as an invalid group with its message', async () => {
    simulateCall.mockRejectedValue(new Error('rpc down'));
    const out = await verifyProofBatch(makeClient(simulateCall), proofs);
    expect(out.every((r) => r.valid === false && r.error === 'rpc down')).toBe(true);
  });
});
