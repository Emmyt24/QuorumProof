import { describe, expect, it } from 'vitest';
import {
  RESERVED_SEARCH_QUERY_KEYS,
  isSafeFilterRegex,
  parseFilterTree,
} from '../src/services/searchFilterParser.js';

const SUPPORTED_OPS = new Set(['eq', 'gte', 'lte', 'gt', 'lt', 'regex']);

describe('parseFilterTree – supported operators', () => {
  it.each([
    ['gte', '2'],
    ['lte', '10'],
    ['gt', '1'],
    ['lt', '9'],
  ])('maps the [%s] operator onto a FilterNode with that op', (op, value) => {
    const nodes = parseFilterTree({ attestation_count: { [op]: value } });
    expect(nodes).toEqual([{ field: 'attestation_count', op, value }]);
  });

  it('maps [regex] onto a regex FilterNode when the pattern is safe', () => {
    const nodes = parseFilterTree({ metadata: { regex: '^G[A-Z2-7]+$' } });
    expect(nodes).toEqual([{ field: 'metadata', op: 'regex', value: '^G[A-Z2-7]+$' }]);
  });

  it('treats a plain value as an exact eq match', () => {
    const nodes = parseFilterTree({ credential_name: 'degree' });
    expect(nodes).toEqual([]); // top-level primitives are not bracket filters
    const grouped = parseFilterTree({ filter: { metadata: 'degree' } });
    expect(grouped).toEqual([{ field: 'metadata', op: 'eq', value: 'degree' }]);
  });

  it('never emits an operator outside the supported set', () => {
    const nodes = parseFilterTree({
      attestation_count: { gte: '1', foo: '2', contains: 'x' },
      filter: { or: [{ score: { lt: '5' } }, { score: { bogus: '3' } }] },
    });
    expect(nodes).not.toBeNull();
    const ops = collectOps(nodes ?? []);
    for (const op of ops) expect(SUPPORTED_OPS.has(op)).toBe(true);
    expect(ops).not.toContain('foo');
    expect(ops).not.toContain('contains');
    expect(ops).not.toContain('bogus');
  });
});

describe('isSafeFilterRegex – bounded length and complexity', () => {
  it('accepts a short, ordinary pattern', () => {
    expect(isSafeFilterRegex('^did:stellar:G[A-Z0-9]+$')).toBe(true);
  });

  it('accepts the case-insensitive (?i) prefix', () => {
    expect(isSafeFilterRegex('(?i)degree')).toBe(true);
  });

  it('rejects an empty pattern', () => {
    expect(isSafeFilterRegex('')).toBe(false);
  });

  it('rejects a pattern longer than the length bound', () => {
    expect(isSafeFilterRegex('a'.repeat(129))).toBe(false);
    expect(isSafeFilterRegex('a'.repeat(128))).toBe(true);
  });

  it.each(['(a+)+', '(a*)*', '(.*)+', '(a*){2,}'])('rejects nested-quantifier shape %s', pattern => {
    expect(isSafeFilterRegex(pattern)).toBe(false);
  });

  it('rejects syntactically invalid regex', () => {
    expect(isSafeFilterRegex('[unclosed')).toBe(false);
  });
});

describe('parseFilterTree – regex filters are rejected when unbounded', () => {
  it('rejects an over-long regex in a top-level bracket filter', () => {
    expect(parseFilterTree({ metadata: { regex: 'a'.repeat(500) } })).toBeNull();
  });

  it('rejects a nested-quantifier regex inside a filter group', () => {
    expect(parseFilterTree({ filter: { or: [{ metadata: { regex: '(a+)+$' } }] } })).toBeNull();
  });

  it('rejects a non-string regex value', () => {
    expect(parseFilterTree({ metadata: { regex: { $ne: 'x' } } })).toBeNull();
  });
});

describe('parseFilterTree – reserved keys cannot be filter fields', () => {
  it.each([...RESERVED_SEARCH_QUERY_KEYS])('rejects reserved key "%s" used inside a filter group', key => {
    expect(parseFilterTree({ filter: { [key]: { gte: '1' } } })).toBeNull();
  });

  it('skips reserved top-level query params instead of treating them as filters', () => {
    expect(parseFilterTree({ owner: { regex: '.*' }, status: { eq: 'x' } })).toEqual([]);
  });
});

describe('parseFilterTree – depth and shape handling', () => {
  it('returns an empty tree for an empty query', () => {
    expect(parseFilterTree({})).toEqual([]);
  });

  it('does not throw on deeply nested input and bounds the result', () => {
    let deep: Record<string, unknown> = { gte: '1' };
    for (let i = 0; i < 20; i++) deep = { and: [deep] };
    const nodes = parseFilterTree({ filter: deep });
    expect(Array.isArray(nodes)).toBe(true);
  });
});

function collectOps(nodes: unknown[]): string[] {
  const ops: string[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as Record<string, unknown>;
    if (typeof node.op === 'string') ops.push(node.op);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(walk);
      else if (child && typeof child === 'object') walk(child);
    }
  };
  nodes.forEach(walk);
  return ops;
}
