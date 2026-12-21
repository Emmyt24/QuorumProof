/**
 * Request validation for the v2 revocation registry (issue #2115).
 *
 * Covers POST / and DELETE /:credentialId: credential ID format, revoked_by,
 * and the size and emptiness rules for reason text.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import revocationRegistryRouter, {
  MAX_REVOCATION_REASON_LENGTH,
  _revocationRegistry,
} from '../src/routes/v2/revocationRegistry.js';

const app = express();
app.use(express.json());
app.use('/api/v2/revocation-registry', revocationRegistryRouter);

const BASE = '/api/v2/revocation-registry';

describe('POST /api/v2/revocation-registry validation (#2115)', () => {
  beforeEach(() => {
    _revocationRegistry.clear();
  });

  it.each([
    ['zero', 0],
    ['negative', -4],
    ['fractional', 1.5],
    ['non-numeric string', 'abc'],
    ['numeric string with trailing garbage', '12abc'],
    ['signed string', '-3'],
    ['leading zero string', '007'],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 2],
    ['missing', undefined],
  ])('rejects credential_id that is %s', async (_label, credentialId) => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: credentialId, revoked_by: 'GABC' }] });

    expect(res.status).toBe(400);
    expect(res.body.type).toMatch(/invalid-parameter/);
    expect(_revocationRegistry.size).toBe(0);
  });

  it('accepts a positive integer credential_id given as a string', async () => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: '42', revoked_by: 'GABC' }] });

    expect(res.status).toBe(201);
    expect(res.body.added[0].credential_id).toBe(42);
  });

  it('rejects an empty reason string', async () => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 1, revoked_by: 'GABC', reason: '' }] });

    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/reason must not be empty/);
    expect(_revocationRegistry.size).toBe(0);
  });

  it('rejects a whitespace-only reason', async () => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 1, revoked_by: 'GABC', reason: '   \n\t ' }] });

    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/reason must not be empty/);
  });

  it('rejects a reason longer than the maximum length', async () => {
    const res = await request(app)
      .post(BASE)
      .send({
        entries: [{
          credential_id: 1,
          revoked_by: 'GABC',
          reason: 'x'.repeat(MAX_REVOCATION_REASON_LENGTH + 1),
        }],
      });

    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/at most 500 characters/);
    expect(_revocationRegistry.size).toBe(0);
  });

  it('accepts a reason exactly at the maximum length', async () => {
    const res = await request(app)
      .post(BASE)
      .send({
        entries: [{
          credential_id: 1,
          revoked_by: 'GABC',
          reason: 'x'.repeat(MAX_REVOCATION_REASON_LENGTH),
        }],
      });

    expect(res.status).toBe(201);
  });

  it('rejects a non-string reason', async () => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 1, revoked_by: 'GABC', reason: 99 }] });

    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/reason must be a string/);
  });

  it('allows an omitted reason and stores it as null', async () => {
    const res = await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 3, revoked_by: 'GABC' }] });

    expect(res.status).toBe(201);
    expect(res.body.added[0].reason).toBeNull();
  });

  it('does not partially apply a batch when a later entry is invalid', async () => {
    const res = await request(app)
      .post(BASE)
      .send({
        entries: [
          { credential_id: 10, revoked_by: 'GABC' },
          { credential_id: 11, revoked_by: 'GABC', reason: '' },
        ],
      });

    expect(res.status).toBe(400);
    expect(_revocationRegistry.has(10)).toBe(false);
    expect(_revocationRegistry.has(11)).toBe(false);
    expect(_revocationRegistry.size).toBe(0);
  });
});

describe('DELETE /api/v2/revocation-registry/:credentialId validation (#2115)', () => {
  beforeEach(() => {
    _revocationRegistry.clear();
  });

  it.each(['0', '-1', 'abc', '3.5', '12abc', '007'])(
    'rejects malformed credentialId %s',
    async (credentialId) => {
      const res = await request(app).delete(`${BASE}/${credentialId}`);

      expect(res.status).toBe(400);
      expect(res.body.type).toMatch(/invalid-parameter/);
    },
  );

  it('rejects an empty reason in the request body', async () => {
    await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 5, revoked_by: 'GABC' }] });

    const res = await request(app)
      .delete(`${BASE}/5`)
      .send({ reason: '   ' });

    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/reason must not be empty/);
    expect(_revocationRegistry.has(5)).toBe(true);
  });

  it('rejects an oversized reason in the request body', async () => {
    await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 6, revoked_by: 'GABC' }] });

    const res = await request(app)
      .delete(`${BASE}/6`)
      .send({ reason: 'x'.repeat(MAX_REVOCATION_REASON_LENGTH + 1) });

    expect(res.status).toBe(400);
    expect(_revocationRegistry.has(6)).toBe(true);
  });

  it('removes the entry when a valid reason is supplied', async () => {
    await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 8, revoked_by: 'GABC' }] });

    const res = await request(app)
      .delete(`${BASE}/8`)
      .send({ reason: 'issued in error' });

    expect(res.status).toBe(200);
    expect(res.body.revoked).toBe(false);
    expect(_revocationRegistry.has(8)).toBe(false);
  });

  it('still removes the entry when no body is sent', async () => {
    await request(app)
      .post(BASE)
      .send({ entries: [{ credential_id: 9, revoked_by: 'GABC' }] });

    const res = await request(app).delete(`${BASE}/9`);

    expect(res.status).toBe(200);
    expect(_revocationRegistry.has(9)).toBe(false);
  });
});
