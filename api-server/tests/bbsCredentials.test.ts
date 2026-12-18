/**
 * Tests for the v2 BBS+ credentials route (Issues #2184, #2185, #2186).
 *
 * The database is replaced with an in-memory pool. Tests that sign or present
 * need the Rust `bbs_signer` binary, so they run only when BBS_SIGNER_BIN points
 * at a build of it:
 *   cargo build --manifest-path contracts/bbs_plus_v1/Cargo.toml \
 *     --features cli --bin bbs_signer
 *   BBS_SIGNER_BIN=contracts/bbs_plus_v1/target/debug/bbs_signer npm test -- bbsCredentials
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// In-memory stand-in for the bbs_credentials table. Only the statements the
// route issues are supported; anything else fails the test loudly.
const db = vi.hoisted(() => {
  const rows: Array<Record<string, unknown>> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO bbs_credentials')) {
      const [id, stellar_address, claim_type, metadata_hash, issuer_key, signature] = params as string[];
      const row = {
        id,
        stellar_address,
        claim_type,
        metadata_hash,
        issuer_key,
        signature,
        status: 'active',
        issued_at: new Date(),
      };
      rows.push(row);
      return { rows: [row] };
    }
    if (sql.includes('FROM bbs_credentials WHERE id = $1')) {
      return { rows: rows.filter((r) => r.id === params[0]) };
    }
    throw new Error(`unexpected query in bbsCredentials test: ${sql}`);
  };
  return { rows, query };
});

vi.mock('../src/db.js', () => ({
  getPool: () => ({ query: db.query }),
}));

import bbsCredentialsRouter from '../src/routes/v2/bbsCredentials.js';
import { getBbsSigner } from '../src/services/bbsSigner.js';

const app = express();
app.use(express.json());
app.use('/api/v2/bbs-credentials', bbsCredentialsRouter);

const SIGNER_BIN = process.env.BBS_SIGNER_BIN;
// Small canonical scalar (a valid, non-zero secret key).
const TEST_SECRET = '07' + '0'.repeat(62);

const ENV_KEYS = ['BBS_SIGNER_BIN', 'BBS_ISSUER_SECRET_KEY'] as const;
const savedEnv: Record<string, string | undefined> = {};

function setSignerEnv(configured: boolean) {
  for (const key of ENV_KEYS) {
    if (!configured) delete process.env[key];
  }
  if (configured) {
    process.env.BBS_SIGNER_BIN = SIGNER_BIN;
    process.env.BBS_ISSUER_SECRET_KEY = TEST_SECRET;
  }
}

const credentialBody = {
  stellar_address: 'GABC',
  claim_type: 'degree',
  metadata_hash: 'sha256:abc',
};

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(() => {
  db.rows.length = 0;
  setSignerEnv(false);
});

// ─────────────────────────────────────────────────────────────────────────────
// Always-on: behaviour without a signer
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/v2/bbs-credentials without a configured signer (#2184)', () => {
  it('refuses issuance with 503 and stores nothing', async () => {
    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: 'any' });

    expect(res.status).toBe(503);
    expect(res.body.type).toMatch(/signer-not-configured/);
    expect(db.rows).toHaveLength(0);
  });

  it('treats a malformed issuer secret as misconfiguration, not as "no signer"', async () => {
    process.env.BBS_SIGNER_BIN = SIGNER_BIN ?? '/nonexistent/bbs_signer';
    process.env.BBS_ISSUER_SECRET_KEY = 'not-hex';

    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: 'any' });

    expect(res.status).toBe(503);
    expect(db.rows).toHaveLength(0);
    expect(() => getBbsSigner()).toThrow();
  });

  it('never stores a random fallback signature', async () => {
    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: 'any' });

    expect(res.status).not.toBe(201);
    expect(db.rows.find((r) => typeof r.signature === 'string')).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Signer-backed: requires BBS_SIGNER_BIN
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!SIGNER_BIN)('BBS+ signing with bbs_signer (#2184)', () => {
  beforeEach(() => {
    setSignerEnv(true);
  });

  async function issuerKey(): Promise<string> {
    const signer = getBbsSigner();
    expect(signer).not.toBeNull();
    return signer!.issuerPublicKey();
  }

  it('stores a 112-byte BBS+ signature that verifies against the issuer key', async () => {
    const key = await issuerKey();
    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: key });

    expect(res.status).toBe(201);
    expect(res.body.issuer_key).toBe(key);

    const stored = db.rows[0];
    const signature = Buffer.from(stored.signature as string, 'base64');
    expect(signature.length).toBe(112);

    const valid = await getBbsSigner()!.verifySignature({
      contextId: 'quorumproof-bbs-credential-v2',
      publicKey: key,
      signature,
      messages: [credentialBody.stellar_address, credentialBody.claim_type, credentialBody.metadata_hash],
    });
    expect(valid).toBe(true);
  });

  it('the stored signature does not verify once a signed attribute changes', async () => {
    const key = await issuerKey();
    await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: key });

    const signature = Buffer.from(db.rows[0].signature as string, 'base64');
    const valid = await getBbsSigner()!.verifySignature({
      contextId: 'quorumproof-bbs-credential-v2',
      publicKey: key,
      signature,
      messages: [credentialBody.stellar_address, 'license', credentialBody.metadata_hash],
    });
    expect(valid).toBe(false);
  });

  it('signatures are randomised, so two issuances of the same data differ', async () => {
    const key = await issuerKey();
    await request(app).post('/api/v2/bbs-credentials').send({ ...credentialBody, issuer_key: key });
    await request(app).post('/api/v2/bbs-credentials').send({ ...credentialBody, issuer_key: key });

    expect(db.rows[0].signature).not.toBe(db.rows[1].signature);
  });

  it('rejects an issuer_key that is not the configured issuer key', async () => {
    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: 'bbs-key-001' });

    expect(res.status).toBe(400);
    expect(res.body.type).toMatch(/issuer-key-mismatch/);
    expect(db.rows).toHaveLength(0);
  });
});
