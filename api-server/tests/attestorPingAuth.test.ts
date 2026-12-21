/**
 * Authentication for POST /api/attestors/:id/status/ping (issue #2117).
 *
 *   - No or invalid token            -> 401
 *   - Valid token, no linked wallet  -> 403
 *   - Valid token, other attestor's address -> 403
 *   - Valid token, matching address  -> 204
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttestorsRouter } from '../src/routes/attestors.js';
import { SessionManager, _setDefaultSessionManagerForTest } from '../src/services/sessionManager.js';
import { UserWalletStore, _setDefaultUserWalletStoreForTest } from '../src/services/userWalletStore.js';

// Registry entries used below. att_mit's address is in ATTESTOR_REGISTRY.
const OWN_ATTESTOR_ID = 'att_mit';
const OWN_ADDRESS = 'GATECH0000000000000000000000000000000000000000000001';
const OTHER_ATTESTOR_ID = 'att_usp';

const PING_BODY = { ok: true, response_ms: 42 };

describe('POST /api/attestors/:id/status/ping authentication (#2117)', () => {
  let tempDir: string;
  let token: string;
  let otherUserToken: string;
  let unlinkedToken: string;
  let walletStore: UserWalletStore;
  let app: express.Express;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-attestor-ping-auth-secret';
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attestor-ping-auth-'));

    const sessions = new SessionManager({ dataDir: path.join(tempDir, 'sessions') });
    _setDefaultSessionManagerForTest(sessions);
    token = sessions.createSession('attestor-owner').accessToken;
    otherUserToken = sessions.createSession('other-attestor-owner').accessToken;
    unlinkedToken = sessions.createSession('no-wallet-user').accessToken;

    walletStore = new UserWalletStore({ dataDir: path.join(tempDir, 'wallets') });
    _setDefaultUserWalletStoreForTest(walletStore);
    walletStore.link('attestor-owner', OWN_ADDRESS);
    walletStore.link('other-attestor-owner', 'GBOTHERADDRESSNOTTHESAME0000000000000000000000000000');

    app = express();
    app.use(express.json());
    app.use('/api/attestors', createAttestorsRouter());
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    _setDefaultSessionManagerForTest(undefined);
    _setDefaultUserWalletStoreForTest(undefined);
  });

  const pingPath = (id: string) => `/api/attestors/${id}/status/ping`;

  it('rejects an unauthenticated request with 401', async () => {
    const res = await request(app).post(pingPath(OWN_ATTESTOR_ID)).send(PING_BODY);

    expect(res.status).toBe(401);
  });

  it('rejects a malformed or forged bearer token with 401', async () => {
    const res = await request(app)
      .post(pingPath(OWN_ATTESTOR_ID))
      .set('Authorization', 'Bearer not.a.real.token')
      .send(PING_BODY);

    expect(res.status).toBe(401);
  });

  it('rejects an authenticated user with no linked wallet with 403', async () => {
    const res = await request(app)
      .post(pingPath(OWN_ATTESTOR_ID))
      .set('Authorization', `Bearer ${unlinkedToken}`)
      .send(PING_BODY);

    expect(res.status).toBe(403);
  });

  it("rejects a caller posting for a different attestor's id with 403", async () => {
    const res = await request(app)
      .post(pingPath(OWN_ATTESTOR_ID))
      .set('Authorization', `Bearer ${otherUserToken}`)
      .send(PING_BODY);

    expect(res.status).toBe(403);
  });

  it('rejects the owner posting for an attestor whose address they do not hold', async () => {
    const res = await request(app)
      .post(pingPath(OTHER_ATTESTOR_ID))
      .set('Authorization', `Bearer ${token}`)
      .send(PING_BODY);

    expect(res.status).toBe(403);
  });

  it('accepts the attestor owner posting for their own id with 204', async () => {
    const res = await request(app)
      .post(pingPath(OWN_ATTESTOR_ID))
      .set('Authorization', `Bearer ${token}`)
      .send(PING_BODY);

    expect(res.status).toBe(204);
  });

  it('still returns 404 for an unknown attestor id when authenticated', async () => {
    const res = await request(app)
      .post(pingPath('att_does_not_exist'))
      .set('Authorization', `Bearer ${token}`)
      .send(PING_BODY);

    expect(res.status).toBe(404);
  });

  it('still validates the body for the authorised owner', async () => {
    const res = await request(app)
      .post(pingPath(OWN_ATTESTOR_ID))
      .set('Authorization', `Bearer ${token}`)
      .send({ ok: 'yes', response_ms: 42 });

    expect(res.status).toBe(400);
  });
});
