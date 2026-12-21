/**
 * Date range validation for credential audit reports — issue #2122.
 *
 * An unusable change history (non-finite timestamps, out-of-range values, or
 * an inverted order) must be rejected before it reaches the report, rather
 * than being cast through `as any`.
 */

import { describe, it, expect, vi } from 'vitest';

// The audit trail module loads the database pool at import time.
vi.mock('../src/db.js', () => ({ getPool: vi.fn() }));

import {
  buildDateRange,
  CredentialAuditTrail,
  InvalidDateRangeError,
  type ChangeHistory,
  type CredentialChange,
} from '../src/services/credentialAuditTrail.js';

function change(changedAt: number, overrides: Partial<CredentialChange> = {}): CredentialChange {
  return {
    change_id: `c-${changedAt}`,
    credential_id: 1n,
    field_name: 'status',
    old_value: 'a',
    new_value: 'b',
    changed_at: changedAt,
    changed_by: 'GABC',
    change_reason: 'test',
    hash: 'h',
    ...overrides,
  };
}

const T1 = Date.UTC(2026, 0, 1);
const T2 = Date.UTC(2026, 5, 1);

describe('buildDateRange', () => {
  it('returns N/A on both ends for an empty history', () => {
    expect(buildDateRange([])).toEqual({ from: 'N/A', to: 'N/A' });
  });

  it('bounds the range by the first and last change in ASC order', () => {
    expect(buildDateRange([change(T1), change(T2)])).toEqual({
      from: new Date(T1).toISOString(),
      to: new Date(T2).toISOString(),
    });
  });

  it('accepts a single change as a zero-width range', () => {
    expect(buildDateRange([change(T1)])).toEqual({
      from: new Date(T1).toISOString(),
      to: new Date(T1).toISOString(),
    });
  });

  it('rejects a NaN timestamp', () => {
    expect(() => buildDateRange([change(NaN)])).toThrow(InvalidDateRangeError);
  });

  it('rejects an infinite timestamp at the end of the range', () => {
    expect(() => buildDateRange([change(T1), change(Infinity)])).toThrow(/last change/);
  });

  it('rejects a timestamp outside the representable Date range', () => {
    expect(() => buildDateRange([change(8.64e15 + 1)])).toThrow(InvalidDateRangeError);
  });

  it('rejects an inverted range (first change after last change)', () => {
    expect(() => buildDateRange([change(T2), change(T1)])).toThrow(
      /not in chronological order/,
    );
  });

  it('rejects a non-numeric timestamp', () => {
    const bad = { changed_at: '2026-01-01' as unknown as number };
    expect(() => buildDateRange([bad])).toThrow(/not a finite number/);
  });
});

describe('CredentialAuditTrail.generateAuditReport — date range', () => {
  function withHistory(changes: CredentialChange[]) {
    const trail = new CredentialAuditTrail();
    const history: ChangeHistory = {
      changes,
      integrity_verified: true,
      last_verified_at: Date.now(),
    };
    vi.spyOn(trail, 'getChangeHistory').mockResolvedValue(history);
    return trail;
  }

  it('returns a typed date_range for a valid history', async () => {
    const report = await withHistory([change(T1), change(T2)]).generateAuditReport(1n);
    expect(report.date_range).toEqual({
      from: new Date(T1).toISOString(),
      to: new Date(T2).toISOString(),
    });
    expect(report.integrity_status).toBe('verified');
  });

  it('rejects an invalid range instead of emitting it in the report', async () => {
    const trail = withHistory([change(T2), change(T1)]);
    await expect(trail.generateAuditReport(1n)).rejects.toBeInstanceOf(InvalidDateRangeError);
  });

  it('rejects a history containing a non-finite timestamp', async () => {
    const trail = withHistory([change(NaN)]);
    await expect(trail.generateAuditReport(1n)).rejects.toThrow(InvalidDateRangeError);
  });
});
