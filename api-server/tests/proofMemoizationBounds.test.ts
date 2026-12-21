import { describe, it, expect, afterEach } from 'vitest';
import { ProofMemoizationService, buildProofCacheKey } from '../src/services/proofMemoization.js';

/**
 * Issue #2132 — the proof memoization cache must be bounded (LRU eviction)
 * and expose its hit and eviction counters.
 */
describe('ProofMemoizationService bounds (#2132)', () => {
  const instances: ProofMemoizationService[] = [];
  const make = (opts: ConstructorParameters<typeof ProofMemoizationService>[0]) => {
    const svc = new ProofMemoizationService({ sweepIntervalMs: 0, ...opts });
    instances.push(svc);
    return svc;
  };
  const keyFor = (i: number) => buildProofCacheKey(i, 'age_over_18', `proof-${i}`);

  afterEach(() => {
    for (const svc of instances.splice(0)) svc.destroy();
  });

  it('stays within maxEntries under a burst of distinct proofs', () => {
    const svc = make({ maxEntries: 100 });

    for (let i = 0; i < 5_000; i++) {
      svc.set(keyFor(i), i, 'age_over_18', true);
      expect(svc.getStats().size).toBeLessThanOrEqual(100);
    }

    const stats = svc.getStats();
    expect(stats.size).toBe(100);
    expect(stats.sizeEvictions).toBe(4_900);
  });

  it('evicts the least recently used entry, not the oldest inserted one', () => {
    const svc = make({ maxEntries: 3 });
    svc.set(keyFor(1), 1, 'age_over_18', true);
    svc.set(keyFor(2), 2, 'age_over_18', true);
    svc.set(keyFor(3), 3, 'age_over_18', true);

    // Touch entry 1 so entry 2 becomes the least recently used.
    expect(svc.get(keyFor(1))).toBeDefined();

    svc.set(keyFor(4), 4, 'age_over_18', true);

    expect(svc.get(keyFor(1))).toBeDefined();
    expect(svc.get(keyFor(2))).toBeUndefined();
    expect(svc.get(keyFor(3))).toBeDefined();
    expect(svc.get(keyFor(4))).toBeDefined();
  });

  it('overwriting an existing key does not grow the cache or count as an eviction', () => {
    const svc = make({ maxEntries: 2 });
    svc.set(keyFor(1), 1, 'age_over_18', true);
    svc.set(keyFor(2), 2, 'age_over_18', true);
    svc.set(keyFor(1), 1, 'age_over_18', false);

    expect(svc.getStats().size).toBe(2);
    expect(svc.getStats().sizeEvictions).toBe(0);
    expect(svc.get(keyFor(1))?.verified).toBe(false);
  });

  it('keeps the credential index consistent when entries are evicted', () => {
    const svc = make({ maxEntries: 2 });
    svc.set(keyFor(1), 7, 'age_over_18', true);
    svc.set(keyFor(2), 8, 'age_over_18', true);
    svc.set(keyFor(3), 9, 'age_over_18', true); // evicts credential 7's entry

    expect(svc.invalidateByCredentialId(7)).toBe(0);
    expect(svc.invalidateByCredentialId(8)).toBe(1);
    expect(svc.getStats().size).toBe(1);
  });

  it('counts hits and misses', () => {
    const svc = make({ maxEntries: 10 });
    svc.set(keyFor(1), 1, 'age_over_18', true);

    svc.get(keyFor(1));
    svc.get(keyFor(2));

    const stats = svc.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
    expect(stats.hitRate).toBe(0.5);
  });

  it('exposes hit and eviction counters in Prometheus format', () => {
    const svc = make({ maxEntries: 1 });
    svc.set(keyFor(1), 1, 'age_over_18', true);
    svc.set(keyFor(2), 2, 'age_over_18', true);
    svc.get(keyFor(2));
    svc.get(keyFor(1));

    const text = svc.getMetricsPrometheus();
    expect(text).toContain('quorumproof_proof_memo_hits_total 1');
    expect(text).toContain('quorumproof_proof_memo_misses_total 1');
    expect(text).toContain('quorumproof_proof_memo_evictions_total{reason="size"} 1');
    expect(text).toContain('quorumproof_proof_memo_max_entries 1');
    expect(text).toContain('quorumproof_proof_memo_entries 1');
  });

  it('rejects a non-positive or non-integer bound', () => {
    expect(() => make({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => make({ maxEntries: 2.5 })).toThrow(RangeError);
  });
});
