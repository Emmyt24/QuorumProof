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

// ─────────────────────────────────────────────────────────────────────────────
// Presentations (#2185)
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/v2/bbs-credentials/:id/present without a configured signer (#2185)', () => {
  it('requires a presentation_context nonce before doing any work', async () => {
    db.rows.push({
      id: 'cred-1',
      stellar_address: 'GABC',
      claim_type: 'degree',
      metadata_hash: 'h',
      issuer_key: 'k',
      signature: Buffer.alloc(112).toString('base64'),
      status: 'active',
      issued_at: new Date(),
    });

    const res = await request(app)
      .post('/api/v2/bbs-credentials/cred-1/present')
      .send({ disclosed_attributes: ['claim_type'] });

    expect(res.status).toBe(400);
    expect(res.body.type).toMatch(/missing-parameter/);
  });
});

describe.skipIf(!SIGNER_BIN)('BBS+ presentations (#2185)', () => {
  const CONTEXT_ID = 'quorumproof-bbs-credential-v2';
  const MESSAGE_COUNT = 3;

  beforeEach(() => {
    setSignerEnv(true);
  });

  async function issueCredential(): Promise<{ id: string; issuer_key: string }> {
    const key = await getBbsSigner()!.issuerPublicKey();
    const res = await request(app)
      .post('/api/v2/bbs-credentials')
      .send({ ...credentialBody, issuer_key: key });
    expect(res.status).toBe(201);
    return { id: res.body.id, issuer_key: key };
  }

  async function present(id: string, body: Record<string, unknown>) {
    return request(app).post(`/api/v2/bbs-credentials/${id}/present`).send(body);
  }

  it('discloses only the requested attributes', async () => {
    const { id } = await issueCredential();
    const res = await present(id, { disclosed_attributes: ['claim_type'], presentation_context: 'nonce-1' });

    expect(res.status).toBe(201);
    expect(res.body.disclosed_attributes).toEqual(['claim_type']);
    expect(res.body.disclosed_values).toEqual({ claim_type: 'degree' });
    // Undisclosed attributes must not appear anywhere in the response.
    expect(res.body.stellar_address).toBeUndefined();
    expect(res.body.metadata_hash).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('GABC');
    expect(JSON.stringify(res.body)).not.toContain('sha256:abc');
    expect(Buffer.from(res.body.presentation_proof, 'base64').length).toBeGreaterThan(0);
  });

  it('a presentation verifies against the issuer key with the disclosed values', async () => {
    const { id, issuer_key } = await issueCredential();
    const res = await present(id, { disclosed_attributes: ['claim_type'], presentation_context: 'nonce-1' });

    const valid = await getBbsSigner()!.verifyPresentation({
      contextId: CONTEXT_ID,
      publicKey: issuer_key,
      proof: Buffer.from(res.body.presentation_proof, 'base64'),
      presentationContext: 'nonce-1',
      messageCount: MESSAGE_COUNT,
      disclosed: [{ index: 1, value: 'degree' }],
    });
    expect(valid).toBe(true);
  });

  it('a presentation fails verification under a different presentation context', async () => {
    const { id, issuer_key } = await issueCredential();
    const res = await present(id, { disclosed_attributes: ['claim_type'], presentation_context: 'nonce-1' });

    const valid = await getBbsSigner()!.verifyPresentation({
      contextId: CONTEXT_ID,
      publicKey: issuer_key,
      proof: Buffer.from(res.body.presentation_proof, 'base64'),
      presentationContext: 'nonce-2',
      messageCount: MESSAGE_COUNT,
      disclosed: [{ index: 1, value: 'degree' }],
    });
    expect(valid).toBe(false);
  });

  it('a presentation fails verification when a disclosed value is changed', async () => {
    const { id, issuer_key } = await issueCredential();
    const res = await present(id, { disclosed_attributes: ['claim_type'], presentation_context: 'nonce-1' });

    const valid = await getBbsSigner()!.verifyPresentation({
      contextId: CONTEXT_ID,
      publicKey: issuer_key,
      proof: Buffer.from(res.body.presentation_proof, 'base64'),
      presentationContext: 'nonce-1',
      messageCount: MESSAGE_COUNT,
      disclosed: [{ index: 1, value: 'license' }],
    });
    expect(valid).toBe(false);
  });

  it('a presentation of every attribute verifies', async () => {
    const { id, issuer_key } = await issueCredential();
    const res = await present(id, {
      disclosed_attributes: ['stellar_address', 'claim_type', 'metadata_hash'],
      presentation_context: 'nonce-all',
    });
    expect(res.status).toBe(201);

    const valid = await getBbsSigner()!.verifyPresentation({
      contextId: CONTEXT_ID,
      publicKey: issuer_key,
      proof: Buffer.from(res.body.presentation_proof, 'base64'),
      presentationContext: 'nonce-all',
      messageCount: MESSAGE_COUNT,
      disclosed: [
        { index: 0, value: 'GABC' },
        { index: 1, value: 'degree' },
        { index: 2, value: 'sha256:abc' },
      ],
    });
    expect(valid).toBe(true);
  });

  it('refuses to present a row whose stored signature is not a BBS+ signature', async () => {
    db.rows.push({
      id: 'legacy-1',
      stellar_address: 'GABC',
      claim_type: 'degree',
      metadata_hash: 'h',
      issuer_key: await getBbsSigner()!.issuerPublicKey(),
      signature: Buffer.alloc(32, 7).toString('base64'),
      status: 'active',
      issued_at: new Date(),
    });

    const res = await present('legacy-1', { disclosed_attributes: ['claim_type'], presentation_context: 'n' });
    expect(res.status).toBe(409);
    expect(res.body.type).toMatch(/credential-signature-invalid/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Attribute name validation (#2186)
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/v2/bbs-credentials/:id/present attribute validation (#2186)', () => {
  beforeEach(() => {
    db.rows.length = 0;
    db.rows.push({
      id: 'cred-attr',
      stellar_address: 'GABC',
      claim_type: 'degree',
      metadata_hash: 'h',
      issuer_key: 'k',
      signature: Buffer.alloc(112).toString('base64'),
      status: 'active',
      issued_at: new Date(),
    });
  });

  async function present(disclosed: unknown[]) {
    return request(app)
      .post('/api/v2/bbs-credentials/cred-attr/present')
      .send({ disclosed_attributes: disclosed, presentation_context: 'nonce' });
  }

  it('rejects a name that is not an attribute of the credential with 400', async () => {
    const res = await present(['date_of_birth']);
    expect(res.status).toBe(400);
    expect(res.body.type).toMatch(/invalid-attribute/);
  });

  it('does not echo the rejected name back to the caller', async () => {
    const res = await present(['date_of_birth']);
    expect(JSON.stringify(res.body)).not.toContain('date_of_birth');
  });

  it('rejects a repeated attribute name with 400', async () => {
    const res = await present(['claim_type', 'claim_type']);
    expect(res.status).toBe(400);
    expect(res.body.type).toMatch(/invalid-attribute/);
  });

  it('gives the same response for unknown, mis-cased, non-string and repeated names', async () => {
    const responses = await Promise.all([
      present(['date_of_birth']),
      present(['Claim_Type']),
      present([42]),
      present(['claim_type', 'claim_type']),
      present(['__proto__']),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(400);
      expect(res.body.type).toBe(responses[0].body.type);
      expect(res.body.title).toBe(responses[0].body.title);
      expect(res.body.detail).toBe(responses[0].body.detail);
    }
  });

  it('does not run the signer for an invalid request', async () => {
    // Signer is unconfigured here; a 503 would show the signer was reached.
    setSignerEnv(false);
    const res = await present(['not_an_attribute']);
    expect(res.status).toBe(400);
  });
});
