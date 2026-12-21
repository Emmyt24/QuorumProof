import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ProofVerificationCache,
  hashProof,
  memoizeProofVerification,
  type ProofVerificationResult,
} from '../src/services/metadataHashCache.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const validResult: ProofVerificationResult = { valid: true };
const invalidResult: ProofVerificationResult = { valid: false, reason: 'bad signature' };

describe('metadataHashCache: hit, miss and invalidation', () => {
  it('misses on an empty cache and hits after set', () => {
    const cache = new ProofVerificationCache();
    const proof = { credentialId: 1, claim: 'kyc' };

    expect(cache.get(proof)).toBeUndefined();
    cache.set(proof, validResult);
    expect(cache.get(proof)).toEqual(validResult);
  });

  it('treats structurally identical proofs with different key order as the same entry', () => {
    const cache = new ProofVerificationCache();
    cache.set({ a: 1, b: { x: 1, y: 2 } }, validResult);

    expect(cache.get({ b: { y: 2, x: 1 }, a: 1 })).toEqual(validResult);
    expect(hashProof({ a: 1, b: { x: 1, y: 2 } })).toBe(hashProof({ b: { y: 2, x: 1 }, a: 1 }));
  });

  it('never returns the previous result after the proof metadata changes', () => {
    const cache = new ProofVerificationCache();
    const before = { credentialId: 1, claim: 'kyc', issuer: 'alice' };
    const after = { credentialId: 1, claim: 'kyc', issuer: 'bob' };

    cache.set(before, validResult);

    // A single changed field must be a different key: a miss, not the old hash.
    expect(cache.get(after)).toBeUndefined();
    expect(hashProof(after)).not.toBe(hashProof(before));
  });

  it('re-verifies a changed proof instead of serving the cached result', async () => {
    const cache = new ProofVerificationCache();
    const verifier = vi.fn(() => invalidResult);
    const original = { credentialId: 7, metadata: 'v1' };
    const changed = { credentialId: 7, metadata: 'v2' };

    cache.set(original, validResult);
    const result = await cache.verify(changed, verifier);

    expect(verifier).toHaveBeenCalledTimes(1);
    expect(result).toEqual(invalidResult);
    expect(cache.get(original)).toEqual(validResult);
  });

  it('invalidate removes only the targeted proof and reports whether it existed', () => {
    const cache = new ProofVerificationCache();
    const a = { id: 'a' };
    const b = { id: 'b' };
    cache.set(a, validResult);
    cache.set(b, invalidResult);

    expect(cache.invalidate(a)).toBe(true);
    expect(cache.invalidate(a)).toBe(false);
    expect(cache.get(a)).toBeUndefined();
    expect(cache.get(b)).toEqual(invalidResult);
  });

  it('invalidateWhere removes every entry matching the predicate', () => {
    const cache = new ProofVerificationCache();
    cache.set({ id: 1 }, validResult);
    cache.set({ id: 2 }, invalidResult);
    cache.set({ id: 3 }, invalidResult);

    const removed = cache.invalidateWhere((r) => r.valid === false);

    expect(removed).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.get({ id: 1 })).toEqual(validResult);
  });

  it('clear empties the cache so every proof misses', () => {
    const cache = new ProofVerificationCache();
    cache.set({ id: 1 }, validResult);
    cache.set({ id: 2 }, validResult);

    cache.clear();

    expect(cache.size).toBe(0);
    expect(cache.get({ id: 1 })).toBeUndefined();
  });

  it('expires entries after ttlMs and treats them as misses', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const cache = new ProofVerificationCache({ ttlMs: 1000 });
    const proof = { id: 'ttl' };

    cache.set(proof, validResult);
    vi.setSystemTime(new Date('2026-01-01T00:00:00.999Z'));
    expect(cache.get(proof)).toEqual(validResult);

    vi.setSystemTime(new Date('2026-01-01T00:00:01Z'));
    expect(cache.get(proof)).toBeUndefined();
  });
});

describe('metadataHashCache: verify memoization', () => {
  it('calls the verifier on a miss and not on a subsequent hit', async () => {
    const cache = new ProofVerificationCache();
    const verifier = vi.fn(() => validResult);
    const proof = { id: 'memo' };

    const first = await cache.verify(proof, verifier);
    const second = await cache.verify(proof, verifier);

    expect(first).toEqual(validResult);
    expect(second).toEqual(validResult);
    expect(verifier).toHaveBeenCalledTimes(1);
  });

  it('supports asynchronous verifiers', async () => {
    const cache = new ProofVerificationCache();
    const verifier = vi.fn(async () => invalidResult);

    await expect(cache.verify({ id: 'async' }, verifier)).resolves.toEqual(invalidResult);
    expect(verifier).toHaveBeenCalledTimes(1);
  });

  it('memoizeProofVerification shares one cache across calls', async () => {
    const verifier = vi.fn(() => validResult);
    const memo = memoizeProofVerification(verifier);

    await memo.verify({ id: 1 });
    await memo.verify({ id: 1 });
    await memo.verify({ id: 2 });

    expect(verifier).toHaveBeenCalledTimes(2);
    expect(memo.cache.size).toBe(2);
  });
});

describe('metadataHashCache: size bounds', () => {
  it('defaults to a maximum of 1000 entries', () => {
    const cache = new ProofVerificationCache();
    for (let i = 0; i < 1005; i++) {
      cache.set({ i }, validResult);
    }
    expect(cache.size).toBe(1000);
  });

  it('never grows beyond maxSize', () => {
    const cache = new ProofVerificationCache({ maxSize: 3 });
    for (let i = 0; i < 10; i++) {
      cache.set({ i }, validResult);
      expect(cache.size).toBeLessThanOrEqual(3);
    }
    expect(cache.size).toBe(3);
  });

  it('evicts the least recently used entry first', () => {
    const cache = new ProofVerificationCache({ maxSize: 2 });
    const a = { id: 'a' };
    const b = { id: 'b' };
    const c = { id: 'c' };

    cache.set(a, validResult);
    cache.set(b, validResult);
    // Touch `a` so `b` becomes the least recently used entry.
    expect(cache.get(a)).toEqual(validResult);
    cache.set(c, validResult);

    expect(cache.get(b)).toBeUndefined();
    expect(cache.get(a)).toEqual(validResult);
    expect(cache.get(c)).toEqual(validResult);
  });

  it('re-setting an existing key does not increase size', () => {
    const cache = new ProofVerificationCache({ maxSize: 2 });
    const proof = { id: 'same' };

    cache.set(proof, validResult);
    cache.set(proof, invalidResult);

    expect(cache.size).toBe(1);
    expect(cache.get(proof)).toEqual(invalidResult);
  });

  it('rejects a maxSize below 1 or non-finite', () => {
    expect(() => new ProofVerificationCache({ maxSize: 0 })).toThrow('maxSize must be >= 1');
    expect(() => new ProofVerificationCache({ maxSize: -5 })).toThrow('maxSize must be >= 1');
    expect(() => new ProofVerificationCache({ maxSize: Number.NaN })).toThrow('maxSize must be >= 1');
    expect(() => new ProofVerificationCache({ maxSize: Infinity })).toThrow('maxSize must be >= 1');
  });
});
