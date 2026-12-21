/**
 * Regression tests for the API server migration runner (Issue #2190).
 *
 * The migrations directory contained `00X_attestor_availability.sql`, which
 * the runner silently skipped because it only discovers `NNNN_name.up.sql`
 * files. The runner now rejects any `.sql` file it does not apply, and the
 * attestor availability table ships as a normal paired migration.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { runMigrations, DEFAULT_MIGRATIONS_DIR } from '../src/migrations/runner.js';

/** Minimal Pool stand-in that records applied migration filenames. */
function fakePool() {
  const appliedRows: { filename: string; checksum: string }[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (typeof sql === 'string' && sql.startsWith('INSERT INTO schema_migrations')) {
        appliedRows.push({ filename: params![0] as string, checksum: params![1] as string });
      } else if (typeof sql === 'string' && sql.startsWith('SELECT filename, checksum FROM schema_migrations')) {
        return { rows: appliedRows };
      }
      return { rows: [] };
    },
    release: () => {},
  };
  return { pool: { connect: async () => client } as unknown as Pool, appliedRows };
}

function tempMigrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'qp-migrations-'));
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(dir, name), sql);
  }
  return dir;
}

describe('migration runner rejects files it does not apply (Issue #2190)', () => {
  // regression: #2190
  /// Before the fix, `00X_*.sql` was silently ignored by `loadMigrations`.
  /// The runner now rejects any `.sql` file it cannot apply.
  it('regression_2190_rejects_unversioned_sql_file', async () => {
    const dir = tempMigrationsDir({
      '0001_init.up.sql': 'CREATE TABLE t (id TEXT PRIMARY KEY);',
      '0001_init.down.sql': 'DROP TABLE t;',
      '00X_placeholder.sql': 'CREATE TABLE skipped (id TEXT PRIMARY KEY);',
    });
    try {
      await expect(
        runMigrations(fakePool().pool, { migrationsDir: dir })
      ).rejects.toThrow(/00X_placeholder\.sql/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // regression: #2190
  /// Before the fix, `.up.sql` names without a numeric prefix were skipped silently.
  it('regression_2190_rejects_up_sql_without_version_prefix', async () => {
    const dir = tempMigrationsDir({
      '0001_init.up.sql': 'CREATE TABLE t (id TEXT PRIMARY KEY);',
      '0001_init.down.sql': 'DROP TABLE t;',
      '00X_placeholder.up.sql': 'CREATE TABLE skipped (id TEXT PRIMARY KEY);',
      '00X_placeholder.down.sql': 'DROP TABLE skipped;',
    });
    try {
      await expect(
        runMigrations(fakePool().pool, { migrationsDir: dir })
      ).rejects.toThrow(/00X_placeholder\.up\.sql/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // regression: #2190
  /// Before the fix, an orphan `.down.sql` file was left unaccounted for.
  it('regression_2190_rejects_orphan_down_migration', async () => {
    const dir = tempMigrationsDir({
      '0001_init.up.sql': 'CREATE TABLE t (id TEXT PRIMARY KEY);',
      '0001_init.down.sql': 'DROP TABLE t;',
      '0002_orphan.down.sql': 'DROP TABLE other;',
    });
    try {
      await expect(
        runMigrations(fakePool().pool, { migrationsDir: dir })
      ).rejects.toThrow(/0002_orphan\.down\.sql/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('repository migrations (Issue #2190)', () => {
  // regression: #2190
  /// `00X_attestor_availability.sql` was never applied; the table now ships as
  /// the versioned `0011_attestor_availability` pair.
  it('regression_2190_applies_attestor_availability_as_0011', async () => {
    const applied = await runMigrations(fakePool().pool, { migrationsDir: DEFAULT_MIGRATIONS_DIR });
    const files = readdirSync(DEFAULT_MIGRATIONS_DIR);
    expect(applied).toContain('0011_attestor_availability.up.sql');
    expect(files).toContain('0011_attestor_availability.down.sql');
    expect(files).not.toContain('00X_attestor_availability.sql');
  });

  // regression: #2190
  /// Every `.sql` file in the migrations directory must be either an applied
  /// `.up.sql` migration or its paired `.down.sql` file.
  it('regression_2190_every_sql_file_is_applied_or_paired', async () => {
    const applied = await runMigrations(fakePool().pool, { migrationsDir: DEFAULT_MIGRATIONS_DIR });
    const appliedUps = new Set(applied);
    const pairedDowns = new Set(applied.map((f) => f.replace(/\.up\.sql$/, '.down.sql')));
    const sqlFiles = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
    expect(sqlFiles.length).toBeGreaterThan(0);
    for (const file of sqlFiles) {
      expect(appliedUps.has(file) || pairedDowns.has(file), `${file} is not applied or paired`).toBe(true);
    }
  });
});
