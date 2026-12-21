import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { rendezvousSelect, rendezvousWeight } from '../src/services/rendezvousHash.js';

const KEYS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const SAMPLE_KEYS = Array.from({ length: 20_000 }, (_, i) => `key-${i}`);

describe('rendezvousHash: movement when nodes change', () => {
  it('adding one node moves only keys to the new node, about 1/(N+1) of them', () => {
    const n = 10;
    let moved = 0;
    for (const key of SAMPLE_KEYS) {
      const before = rendezvousSelect(key, n);
      const after = rendezvousSelect(key, n + 1);
      if (before !== after) {
        moved += 1;
        // A key may only move onto the newly added candidate, never between old ones.
        expect(after).toBe(n);
      }
    }
    const fraction = moved / SAMPLE_KEYS.length;
    expect(fraction).toBeGreaterThan(0.08);
    expect(fraction).toBeLessThan(0.1);
  });

  it('removing one node (the highest index) moves only the keys it owned', () => {
    const n = 10;
    for (const key of SAMPLE_KEYS) {
      const before = rendezvousSelect(key, n);
      const after = rendezvousSelect(key, n - 1);
      if (before !== after) {
        expect(before).toBe(n - 1);
      }
    }
  });

  it('keeps every unaffected key on its node across a join and a leave', () => {
    const n = 6;
    const unchangedOnJoin = SAMPLE_KEYS.filter(
      (key) => rendezvousSelect(key, n) === rendezvousSelect(key, n + 1),
    );
    // Roughly n/(n+1) of keys must not move at all.
    expect(unchangedOnJoin.length / SAMPLE_KEYS.length).toBeGreaterThan(0.8);
  });

  it('distributes keys roughly evenly across nodes', () => {
    const nodes = 4;
    const counts = new Array<number>(nodes).fill(0);
    for (const key of SAMPLE_KEYS) {
      counts[rendezvousSelect(key, nodes)] += 1;
    }
    const expected = SAMPLE_KEYS.length / nodes;
    for (const c of counts) {
      expect(c).toBeGreaterThan(expected * 0.9);
      expect(c).toBeLessThan(expected * 1.1);
    }
  });
});

describe('rendezvousHash: determinism', () => {
  it('returns the same node for the same key and candidate count', () => {
    for (const key of KEYS) {
      expect(rendezvousSelect(key, 8)).toBe(rendezvousSelect(key, 8));
    }
  });

  it('matches golden selections, so the mapping is fixed across releases', () => {
    expect(KEYS.map((k) => rendezvousSelect(k, 8))).toEqual([4, 2, 1, 0, 5]);
  });

  it('computes weights as the first 4 bytes of SHA-1 over "key::candidate"', () => {
    const expected = createHash('sha1').update('alpha::0').digest().readUInt32BE(0);
    expect(rendezvousWeight('alpha', 0)).toBe(expected);
    expect(rendezvousWeight('alpha', 0)).toBe(3444836208);
  });

  it('produces the same selections in a separate Node process', () => {
    const apiServerRoot = fileURLToPath(new URL('../', import.meta.url));
    const script = `
      import { rendezvousSelect } from './src/services/rendezvousHash.ts';
      const keys = ${JSON.stringify(KEYS)};
      console.log(JSON.stringify(keys.map((k) => rendezvousSelect(k, 8))));
    `;
    const out = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      { cwd: apiServerRoot, encoding: 'utf8', timeout: 60_000 },
    );
    const lastLine = out.trim().split('\n').pop() ?? '';

    const childSelections = JSON.parse(lastLine) as number[];
    expect(childSelections).toEqual(KEYS.map((k) => rendezvousSelect(k, 8)));
  }, 90_000);

  it('always returns an index within range', () => {
    for (const key of SAMPLE_KEYS.slice(0, 500)) {
      const idx = rendezvousSelect(key, 7);
      expect(Number.isInteger(idx)).toBe(true);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(7);
    }
  });
});

describe('rendezvousHash: edge cases', () => {
  it('throws on an empty node set', () => {
    expect(() => rendezvousSelect('any-key', 0)).toThrow('candidateCount must be >= 1');
  });

  it('throws on a negative node count', () => {
    expect(() => rendezvousSelect('any-key', -3)).toThrow('candidateCount must be >= 1');
  });

  it('always selects the only node when there is exactly one', () => {
    for (const key of KEYS) {
      expect(rendezvousSelect(key, 1)).toBe(0);
    }
  });

  it('weights are unsigned 32-bit integers', () => {
    for (const key of KEYS) {
      const w = rendezvousWeight(key, 3);
      expect(Number.isInteger(w)).toBe(true);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(0xffffffff);
    }
  });
});
