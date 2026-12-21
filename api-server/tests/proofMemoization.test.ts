import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  ProofMemoizationService,
  buildProofCacheKey,
  getDefaultProofMemoizationService,
  _setDefaultProofMemoizationServiceForTest,
} from '../src/services/proofMemoization.js';

// Sweep disabled by default so no background timers outlive a test.
let svc: ProofMemoizationService;

beforeEach(() => {
  svc = new ProofMemoizationService({ sweepIntervalMs: 0 });
});

afterEach(() => {
  svc.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('proofMemoization: cache key covers every input', () => {
  it('produces the same key for identical inputs', () => {
    expect(buildProofCacheKey(1, 'kyc', 'abc')).toBe(buildProofCacheKey(1, 'kyc', 'abc'));
  });

  it('produces a 16-character hex key', () => {
    expect(buildProofCacheKey(1, 'kyc', 'abc')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('changes when the credential ID changes', () => {
    expect(buildProofCacheKey(1, 'kyc', 'abc')).not.toBe(buildProofCacheKey(2, 'kyc', 'abc'));
  });

  it('changes when the claim type changes', () => {
    expect(buildProofCacheKey(1, 'kyc', 'abc')).not.toBe(buildProofCacheKey(1, 'age', 'abc'));
  });

  it('changes when the proof bytes change, for strings and objects', () => {
    expect(buildProofCacheKey(1, 'kyc', 'abc')).not.toBe(buildProofCacheKey(1, 'kyc', 'abd'));
    expect(buildProofCacheKey(1, 'kyc', { p: 1 })).not.toBe(buildProofCacheKey(1, 'kyc', { p: 2 }));
  });

  it('distinguishes proof bytes given as Uint8Array from different bytes', () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([1, 2, 4]);
    expect(buildProofCacheKey(1, 'kyc', a)).not.toBe(buildProofCacheKey(1, 'kyc', b));
    expect(buildProofCacheKey(1, 'kyc', a)).toBe(buildProofCacheKey(1, 'kyc', new Uint8Array([1, 2, 3])));
  });

  it('does not let claim type and proof bytes bleed into each other', () => {
    // Without a separator, ("kyc", "1abc") and ("kyc1", "abc") could collide.
    expect(buildProofCacheKey(1, 'kyc', '1abc')).not.toBe(buildProofCacheKey(1, 'kyc1', 'abc'));
  });
});

describe('proofMemoization: hit and miss', () => {
  it('returns undefined on a miss and the stored result on a hit', () => {
    const key = buildProofCacheKey(1, 'kyc', 'proof');
    expect(svc.get(key)).toBeUndefined();

    svc.set(key, 1, 'kyc', true);
    const hit = svc.get(key);

    expect(hit).toBeDefined();
    expect(hit!.verified).toBe(true);
    expect(hit!.credentialId).toBe(1);
    expect(hit!.claimType).toBe('kyc');
  });

  it('caches a negative verification result as well', () => {
    const key = buildProofCacheKey(1, 'kyc', 'bad');
    svc.set(key, 1, 'kyc', false);
    expect(svc.get(key)!.verified).toBe(false);
  });

  it('a miss recomputes: the caller verifies once, then later lookups are served from cache', () => {
    const verifier = vi.fn((_: string) => true);
    const proof = 'proof-xyz';
    const key = buildProofCacheKey(9, 'age', proof);

    const compute = () => {
      const cached = svc.get(key);
      if (cached) return cached.verified;
      const verified = verifier(proof);
      svc.set(key, 9, 'age', verified);
      return verified;
    };

    expect(compute()).toBe(true);
    expect(compute()).toBe(true);
    expect(compute()).toBe(true);
    expect(verifier).toHaveBeenCalledTimes(1);
  });

  it('tracks hits and misses in stats', () => {
    const key = buildProofCacheKey(1, 'kyc', 'p');
    svc.get(key); // miss
    svc.set(key, 1, 'kyc', true);
    svc.get(key); // hit

    const stats = svc.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
    expect(stats.hitRate).toBeCloseTo(0.5);
    expect(stats.size).toBe(1);
  });
});

describe('proofMemoization: credential-index invalidation', () => {
  it('invalidateByCredentialId removes every cached result for that credential only', () => {
    const kyc1 = buildProofCacheKey(1, 'kyc', 'p1');
    const age1 = buildProofCacheKey(1, 'age', 'p2');
    const kyc2 = buildProofCacheKey(2, 'kyc', 'p3');
    svc.set(kyc1, 1, 'kyc', true);
    svc.set(age1, 1, 'age', true);
    svc.set(kyc2, 2, 'kyc', true);

    expect(svc.invalidateByCredentialId(1)).toBe(2);

    expect(svc.get(kyc1)).toBeUndefined();
    expect(svc.get(age1)).toBeUndefined();
    expect(svc.get(kyc2)).toBeDefined();
    expect(svc.getStats().size).toBe(1);
  });

  it('returns 0 for a credential with nothing cached', () => {
    expect(svc.invalidateByCredentialId(404)).toBe(0);
  });

  it('does not double count entries already removed by TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const short = new ProofMemoizationService({ ttlMs: 1000, sweepIntervalMs: 0 });
    const key = buildProofCacheKey(3, 'kyc', 'p');
    short.set(key, 3, 'kyc', true);

    vi.setSystemTime(new Date('2026-01-01T00:00:05Z'));
    expect(short.get(key)).toBeUndefined(); // lazily evicted by TTL

    expect(short.invalidateByCredentialId(3)).toBe(0);
    short.destroy();
  });

  it('keeps the index consistent after invalidation so new entries are still invalidatable', () => {
    const first = buildProofCacheKey(5, 'kyc', 'a');
    svc.set(first, 5, 'kyc', true);
    svc.invalidateByCredentialId(5);

    const second = buildProofCacheKey(5, 'kyc', 'b');
    svc.set(second, 5, 'kyc', true);

    expect(svc.invalidateByCredentialId(5)).toBe(1);
    expect(svc.get(second)).toBeUndefined();
  });

  it('a credential state change invalidates its entries, so the next lookup recomputes', () => {
    const key = buildProofCacheKey(7, 'kyc', 'proof');
    svc.set(key, 7, 'kyc', true);

    // Credential revoked: caller invalidates, then the next verification must miss.
    svc.invalidateByCredentialId(7);
    expect(svc.get(key)).toBeUndefined();
  });
});

describe('proofMemoization: expiry and size bounds', () => {
  it('treats an entry as valid up to expiresAt and expired after it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const short = new ProofMemoizationService({ ttlMs: 1000, sweepIntervalMs: 0 });
    const key = buildProofCacheKey(1, 'kyc', 'p');
    short.set(key, 1, 'kyc', true);

    vi.setSystemTime(new Date('2026-01-01T00:00:01Z'));
    expect(short.get(key)).toBeDefined();

    vi.setSystemTime(new Date('2026-01-01T00:00:01.001Z'));
    expect(short.get(key)).toBeUndefined();
    expect(short.getStats().ttlEvictions).toBe(1);
    short.destroy();
  });

  it('evicts the oldest entry when maxEntries is exceeded', () => {
    const small = new ProofMemoizationService({ maxEntries: 2, sweepIntervalMs: 0 });
    const k1 = buildProofCacheKey(1, 'kyc', 'a');
    const k2 = buildProofCacheKey(2, 'kyc', 'b');
    const k3 = buildProofCacheKey(3, 'kyc', 'c');

    small.set(k1, 1, 'kyc', true);
    small.set(k2, 2, 'kyc', true);
    small.set(k3, 3, 'kyc', true);

    expect(small.getStats().size).toBe(2);
    expect(small.getStats().sizeEvictions).toBe(1);
    expect(small.get(k1)).toBeUndefined();
    expect(small.get(k3)).toBeDefined();
    small.destroy();
  });

  it('size-evicted entries are also removed from the credential index', () => {
    const small = new ProofMemoizationService({ maxEntries: 1, sweepIntervalMs: 0 });
    small.set(buildProofCacheKey(1, 'kyc', 'a'), 1, 'kyc', true);
    small.set(buildProofCacheKey(2, 'kyc', 'b'), 2, 'kyc', true);

    expect(small.invalidateByCredentialId(1)).toBe(0);
    expect(small.invalidateByCredentialId(2)).toBe(1);
    small.destroy();
  });
});

describe('proofMemoization: default singleton', () => {
  it('returns the same instance and can be replaced for tests', () => {
    const original = getDefaultProofMemoizationService();
    expect(getDefaultProofMemoizationService()).toBe(original);

    const replacement = new ProofMemoizationService({ sweepIntervalMs: 0 });
    _setDefaultProofMemoizationServiceForTest(replacement);
    expect(getDefaultProofMemoizationService()).toBe(replacement);

    _setDefaultProofMemoizationServiceForTest(null);
    replacement.destroy();
    original.destroy();
  });
});
