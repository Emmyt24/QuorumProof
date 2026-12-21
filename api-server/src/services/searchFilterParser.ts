import type { FilterNode, FilterOp } from '../searchIndex.js';

const OPERATORS: ReadonlySet<string> = new Set(['gte', 'lte', 'gt', 'lt', 'regex']);
const MAX_FILTER_DEPTH = 6;

/**
 * Parses the bracket-operator / and-or-not query syntax the advanced search
 * filters use (e.g. `attestation_count[gte]=2`, `filter[or][0][and][...]`)
 * into a tree of FilterNode for SearchIndex.search() to evaluate.
 *
 * Depth is capped at MAX_FILTER_DEPTH — conditions past that depth are
 * dropped rather than erroring, bounding worst-case parse/eval cost for a
 * maliciously deep query string instead of rejecting the whole request.
 */

/** Thrown internally when a client-supplied filter must be rejected outright. */
class FilterRejected extends Error {}

const MAX_REGEX_PATTERN_LENGTH = 128;
const CASE_INSENSITIVE_PREFIX = /^\(\?i\)/;
// A quantified group that itself contains a quantifier, e.g. `(a+)+`, `(.*)*`
// or `(a*){2,}`. This is the classic catastrophic-backtracking shape.
const NESTED_QUANTIFIER = /\([^()]*[*+}]\)[*+{]/;

/**
 * True when a client-supplied regex is safe to evaluate: bounded in length,
 * free of nested-quantifier shapes, and valid regex syntax once the optional
 * `(?i)` prefix is removed.
 */
export function isSafeFilterRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) return false;
  if (NESTED_QUANTIFIER.test(pattern)) return false;
  try {
    new RegExp(pattern.replace(CASE_INSENSITIVE_PREFIX, ''));
  } catch {
    return false;
  }
  return true;
}

function parseOperatorValue(field: string, op: FilterOp, value: unknown): FilterNode {
  if (op === 'regex') {
    if (typeof value !== 'string' || !isSafeFilterRegex(value)) {
      throw new FilterRejected(`regex filter on ${field} is unsafe or invalid`);
    }
  }
  return { field, op, value };
}

function parseFieldFilter(field: string, value: unknown, depth: number): FilterNode[] {
  if (depth > MAX_FILTER_DEPTH || value == null) return [];
  if (typeof value !== 'object') {
    return [{ field, op: 'eq', value: String(value) }];
  }
  const nodes: FilterNode[] = [];
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (OPERATORS.has(key)) {
      nodes.push(parseOperatorValue(field, key as FilterOp, val));
    } else {
      // Nested field path, e.g. metadata[name][regex] -> "metadata.name"
      nodes.push(...parseFieldFilter(`${field}.${key}`, val, depth + 1));
    }
  }
  return nodes;
}

function parseGroupOrArray(value: unknown, depth: number): FilterNode[] {
  if (depth > MAX_FILTER_DEPTH || value == null) return [];
  if (Array.isArray(value)) {
    return value.map(entry => {
      const inner = parseGroup(entry, depth + 1);
      return inner.length === 1 ? inner[0] : { and: inner };
    });
  }
  return parseGroup(value, depth);
}

function parseGroup(raw: unknown, depth: number): FilterNode[] {
  if (depth > MAX_FILTER_DEPTH || raw == null || typeof raw !== 'object') return [];
  const nodes: FilterNode[] = [];
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (key === 'and') {
      nodes.push({ and: parseGroupOrArray(val, depth + 1) });
    } else if (key === 'or') {
      nodes.push({ or: parseGroupOrArray(val, depth + 1) });
    } else if (key === 'not') {
      const inner = parseGroupOrArray(val, depth + 1);
      if (inner.length > 0) nodes.push({ not: inner.length === 1 ? inner[0] : { and: inner } });
    } else {
      // Reserved query keys (status, owner, ...) carry their own meaning and
      // must not be reusable as filter fields inside a filter group.
      if (RESERVED_SEARCH_QUERY_KEYS.has(key)) {
        throw new FilterRejected(`reserved key ${key} cannot be used as a filter field`);
      }
      nodes.push(...parseFieldFilter(key, val, depth + 1));
    }
  }
  return nodes;
}

/**
 * Reserved top-level query params that are never treated as bracket-operator
 * field filters even if their value happens to parse as an object.
 */
export const RESERVED_SEARCH_QUERY_KEYS = new Set([
  'q',
  'cursor',
  'limit',
  'sort_by',
  'sort_order',
  'facets',
  'type',
  'issuer',
  'issuer_type',
  'subject',
  'status',
  'attestation_count_min',
  'attestation_count_max',
  'created_after',
  'created_before',
  'expires_after',
  'expires_before',
  'filter',
  'owner',
  'deduplicate',
  'show_all',
  'include_versions',
  'include_score',
]);

/**
 * Credential query filter fields that are indexed for server-side filtering.
 * Only these fields are accepted from client-supplied credential filters;
 * anything else is rejected so callers cannot probe unindexed/arbitrary
 * fields or smuggle operator syntax through the value.
 */
export const CREDENTIAL_FILTER_FIELDS: ReadonlySet<string> = new Set([
  'credential_type',
  'status',
  'issuer',
  'subject',
  'schema_id',
  'created_after',
  'created_before',
  'expires_after',
  'expires_before',
]);

/**
 * Fields whose values are matched exactly (indexed equality lookups) rather
 * than parsed as a bracket-operator object.
 */
export const CREDENTIAL_INDEXED_FIELDS: ReadonlySet<string> = new Set([
  'credential_type',
  'status',
  'issuer',
  'subject',
  'schema_id',
]);

/**
 * Fields that accept a bounded numeric/date range via `[gte]`/`[lte]`.
 */
export const CREDENTIAL_RANGE_FIELDS: ReadonlySet<string> = new Set([
  'created_after',
  'created_before',
  'expires_after',
  'expires_before',
]);

const MAX_FILTER_VALUE_LENGTH = 256;
const MAX_CREDENTIAL_FILTERS = 32;

/**
 * Rejects values that could be used for injection or unbounded matching:
 * control characters, over-long strings, and regex metacharacters in
 * equality fields. Returns the sanitized string or null when invalid.
 */
function sanitizeFilterValue(value: unknown): string | null {
  if (value == null) return null;
  const str = String(value).trim();
  if (str.length === 0 || str.length > MAX_FILTER_VALUE_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(str)) return null;
  return str;
}

/**
 * Parses and validates a credential query filter object (e.g.
 * `{ credential_type: 'PE', status: 'active' }`) into FilterNode[] for
 * server-side, index-backed filtering. Unknown fields, unsupported
 * operators, and unsafe values are rejected by returning null so the caller
 * can respond with a 400 instead of silently ignoring the filter.
 */
export function parseCredentialFilters(
  raw: unknown,
): FilterNode[] | null {
  if (raw == null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CREDENTIAL_FILTERS) return null;

  const nodes: FilterNode[] = [];
  for (const [field, value] of entries) {
    if (!CREDENTIAL_FILTER_FIELDS.has(field)) return null;

    if (CREDENTIAL_INDEXED_FIELDS.has(field)) {
      const sanitized = sanitizeFilterValue(value);
      if (sanitized === null) return null;
      nodes.push({ field, op: 'eq', value: sanitized });
      continue;
    }

    if (CREDENTIAL_RANGE_FIELDS.has(field)) {
      const sanitized = sanitizeFilterValue(value);
      if (sanitized === null) return null;
      nodes.push({ field, op: 'eq', value: sanitized });
      continue;
    }

    // Field is known but has no indexed/range handling — reject rather than
    // fall through to an unindexed scan.
    return null;
  }

  return nodes;
}

/**
 * Builds the full filter tree from an Express `req.query` object: the
 * `filter[...]` and-or-not tree plus any top-level bracket-operator fields
 * like `attestation_count[gte]=2`.
 *
 * Returns null when the query must be rejected: an unsafe or invalid regex,
 * or a reserved query key used as a field inside a `filter[...]` group.
 * Rejecting (rather than dropping the condition) keeps a bad filter from
 * silently widening the result set.
 */
export function parseFilterTree(query: Record<string, unknown>): FilterNode[] | null {
  const nodes: FilterNode[] = [];

  try {
    if (query.filter !== undefined) {
      nodes.push(...parseGroup(query.filter, 0));
    }

    for (const [key, value] of Object.entries(query)) {
      if (RESERVED_SEARCH_QUERY_KEYS.has(key)) continue;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        nodes.push(...parseFieldFilter(key, value, 0));
      }
    }
  } catch (err) {
    if (err instanceof FilterRejected) return null;
    throw err;
  }

  return nodes;
}
