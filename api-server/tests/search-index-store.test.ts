import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SearchIndexStore } from '../src/services/searchIndexStore.js';
import type { CredentialRecord } from '../src/searchIndex.js';

const ISSUER_A = 'GISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ISSUER_B = 'GISSUERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const HOLDER_A = 'GHOLDERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const HOLDER_B = 'GHOLDERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function cred(overrides: Partial<CredentialRecord> & { id: string }): CredentialRecord {
  return {
    subject: HOLDER_A,
    issuer: ISSUER_A,
    credential_type: 1,
    metadata_hash: 'hash',
    revoked: false,
    suspended: false,
    expires_at: null,
    version: 1,
    ...overrides,
  };
}

const ids = (records: CredentialRecord[]): string[] => records.map(r => r.id).sort();

describe('SearchIndexStore – holder index maintenance', () => {
  let dir: string;
  let store: SearchIndexStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-store-'));
    store = new SearchIndexStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('indexes a credential under its holder and issuer on create', () => {
    store.set(cred({ id: 'c1' }));

    expect(ids(store.getByHolder(HOLDER_A))).toEqual(['c1']);
    expect(ids(store.getByIssuer(ISSUER_A))).toEqual(['c1']);
    expect(store.getByHolder(HOLDER_B)).toEqual([]);
  });

  it('moves a credential to the new holder on transfer', () => {
    store.set(cred({ id: 'c1', subject: HOLDER_A }));
    store.set(cred({ id: 'c1', subject: HOLDER_B, version: 2 }));

    expect(store.getByHolder(HOLDER_A)).toEqual([]);
    expect(ids(store.getByHolder(HOLDER_B))).toEqual(['c1']);
    expect(store.size()).toBe(1);
  });

  it('moves a credential to the new issuer when the issuer changes', () => {
    store.set(cred({ id: 'c1', issuer: ISSUER_A }));
    store.set(cred({ id: 'c1', issuer: ISSUER_B, version: 2 }));

    expect(store.getByIssuer(ISSUER_A)).toEqual([]);
    expect(ids(store.getByIssuer(ISSUER_B))).toEqual(['c1']);
  });

  it('drops a revoked credential from the holder index on revoke (delete)', () => {
    store.set(cred({ id: 'c1' }));
    store.set(cred({ id: 'c2' }));

    store.delete('c1');

    expect(ids(store.getByHolder(HOLDER_A))).toEqual(['c2']);
    expect(store.get('c1')).toBeUndefined();
  });

  it('no longer returns a removed holder once their last credential is deleted', () => {
    store.set(cred({ id: 'only', subject: HOLDER_B }));
    expect(ids(store.getByHolder(HOLDER_B))).toEqual(['only']);

    store.delete('only');

    expect(store.getByHolder(HOLDER_B)).toEqual([]);
    expect(store.size()).toBe(0);
  });

  it('keeps unrelated holders intact when one holder is removed', () => {
    store.set(cred({ id: 'a1', subject: HOLDER_A }));
    store.set(cred({ id: 'b1', subject: HOLDER_B }));

    store.delete('a1');

    expect(store.getByHolder(HOLDER_A)).toEqual([]);
    expect(ids(store.getByHolder(HOLDER_B))).toEqual(['b1']);
  });

  it('ignores deleting an unknown credential', () => {
    store.set(cred({ id: 'c1' }));
    expect(() => store.delete('missing')).not.toThrow();
    expect(ids(store.getByHolder(HOLDER_A))).toEqual(['c1']);
  });

  it('keeps the index consistent under interleaved updates to the same holder', async () => {
    const writers = Array.from({ length: 50 }, (_, i) => async () => {
      // Yield between steps so writers interleave on the single event loop.
      await Promise.resolve();
      store.set(cred({ id: `c${i}`, subject: HOLDER_A }));
      await Promise.resolve();
      if (i % 3 === 0) {
        store.delete(`c${i}`);
      } else if (i % 3 === 1) {
        store.set(cred({ id: `c${i}`, subject: HOLDER_B }));
      }
    });

    await Promise.all(writers.map(w => w()));

    const expectedA = Array.from({ length: 50 }, (_, i) => `c${i}`)
      .filter((_, i) => i % 3 === 2)
      .sort();
    const expectedB = Array.from({ length: 50 }, (_, i) => `c${i}`)
      .filter((_, i) => i % 3 === 1)
      .sort();

    expect(ids(store.getByHolder(HOLDER_A))).toEqual(expectedA);
    expect(ids(store.getByHolder(HOLDER_B))).toEqual(expectedB);
    expect(store.size()).toBe(expectedA.length + expectedB.length);
  });

  it('rebuilds the holder index from disk when a new store opens the same dir', () => {
    store.set(cred({ id: 'c1', subject: HOLDER_A }));
    store.set(cred({ id: 'c2', subject: HOLDER_B }));

    const reopened = new SearchIndexStore(dir);

    expect(ids(reopened.getByHolder(HOLDER_A))).toEqual(['c1']);
    expect(ids(reopened.getByHolder(HOLDER_B))).toEqual(['c2']);
  });
});
