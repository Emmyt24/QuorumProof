import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express, { type Request } from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { requireLinkedWallet } from '../src/middleware/walletAuth.js';
import walletLinkRouter, { buildWalletLinkMessage } from '../src/routes/walletLink.js';
import { UserWalletStore, _setDefaultUserWalletStoreForTest } from '../src/services/userWalletStore.js';
import { SessionManager, _setDefaultSessionManagerForTest } from '../src/services/sessionManager.js';

const USER_ID = 'user-under-test';

/**
 * Builds an app whose route is guarded by requireLinkedWallet. A tiny stub
 * stands in for requireAuth by setting req.auth directly, so these tests
 * exercise the wallet check in isolation.
 */
function guardedApp(opts: { userId?: string | null; claimed?: (req: Request) => unknown }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (opts.userId) req.auth = { sub: opts.userId } as Request['auth'];
    next();
  });
  const claimed = opts.claimed ?? ((req: Request) => (req.body as { holder?: unknown } | undefined)?.holder);
  app.post('/holder-action', requireLinkedWallet(claimed), (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('requireLinkedWallet – wallet-based authorization', () => {
  let tempDir: string;
  let store: UserWalletStore;
  const linked = Keypair.random();
  const other = Keypair.random();

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-auth-'));
    store = new UserWalletStore({ dataDir: path.join(tempDir, 'wallets') });
    store.link(USER_ID, linked.publicKey());
    _setDefaultUserWalletStoreForTest(store);
  });

  afterEach(() => {
    _setDefaultUserWalletStoreForTest(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('accepts a request that claims the address of the linked wallet', async () => {
    const res = await request(guardedApp({ userId: USER_ID }))
      .post('/holder-action')
      .send({ holder: linked.publicKey() });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('rejects a request that claims a different wallet', async () => {
    const res = await request(guardedApp({ userId: USER_ID }))
      .post('/holder-action')
      .send({ holder: other.publicKey() });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/does not match/);
  });

  it('rejects an account that has no linked wallet', async () => {
    const res = await request(guardedApp({ userId: 'user-without-wallet' }))
      .post('/holder-action')
      .send({ holder: linked.publicKey() });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Link a Stellar wallet/);
  });

  it('rejects an unauthenticated request before consulting the wallet store', async () => {
    const res = await request(guardedApp({ userId: null }))
      .post('/holder-action')
      .send({ holder: linked.publicKey() });

    expect(res.status).toBe(401);
  });

  it('fails closed when the wallet store cannot be read', async () => {
    _setDefaultUserWalletStoreForTest({
      getWallet: () => {
        throw new Error('wallet store unavailable');
      },
    } as unknown as UserWalletStore);

    const res = await request(guardedApp({ userId: USER_ID }))
      .post('/holder-action')
      .send({ holder: linked.publicKey() });

    expect(res.status).toBe(500);
    expect(res.body.ok).toBeUndefined();
  });
});

describe('wallet link signature – what a linked wallet proves', () => {
  let tempDir: string;
  let store: UserWalletStore;
  let token: string;

  beforeEach(() => {
    process.env.JWT_SECRET = 'test-wallet-auth-secret';
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wallet-auth-link-'));
    const sessions = new SessionManager({ dataDir: path.join(tempDir, 'sessions') });
    _setDefaultSessionManagerForTest(sessions);
    token = sessions.createSession(USER_ID).accessToken;
    store = new UserWalletStore({ dataDir: path.join(tempDir, 'wallets') });
    _setDefaultUserWalletStoreForTest(store);
  });

  afterEach(() => {
    _setDefaultUserWalletStoreForTest(undefined);
    _setDefaultSessionManagerForTest(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function linkApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/auth/wallet/link', walletLinkRouter);
    return app;
  }

  it('accepts a signature from the wallet being linked, which then passes the guard', async () => {
    const wallet = Keypair.random();
    const message = Buffer.from(buildWalletLinkMessage(USER_ID, wallet.publicKey()), 'utf8');
    const signature = wallet.sign(message).toString('hex');

    const link = await request(linkApp())
      .post('/api/auth/wallet/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ stellarAddress: wallet.publicKey(), signature });
    expect(link.status).toBe(201);

    const guarded = await request(guardedApp({ userId: USER_ID }))
      .post('/holder-action')
      .send({ holder: wallet.publicKey() });
    expect(guarded.status).toBe(200);
  });

  it('rejects a signature produced by a different wallet than the one claimed', async () => {
    const claimed = Keypair.random();
    const signer = Keypair.random();
    const message = Buffer.from(buildWalletLinkMessage(USER_ID, claimed.publicKey()), 'utf8');
    const forged = signer.sign(message).toString('hex');

    const res = await request(linkApp())
      .post('/api/auth/wallet/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ stellarAddress: claimed.publicKey(), signature: forged });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid wallet signature');
    expect(store.getWallet(USER_ID)).toBeUndefined();
  });
});
