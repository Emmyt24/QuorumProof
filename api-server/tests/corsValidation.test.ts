/**
 * Tests for CORS configuration validation — issue #2119.
 *
 * Covers every combination of origin mode (wildcard, explicit list, dynamic
 * function) and credentials flag (unset, true, false), and checks that an
 * invalid combination fails at construction time instead of at request time.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  createCors,
  createCorsFromEnv,
  validateCorsConfig,
  type CorsConfig,
} from '../src/middleware/cors.js';

function makeApp(config: CorsConfig) {
  const app = express();
  app.use(createCors(config));
  app.get('/test', (_req, res) => res.json({ ok: true }));
  return app;
}

describe('validateCorsConfig — wildcard origin with credentials', () => {
  it('rejects origins "*" with credentials: true', () => {
    expect(() => validateCorsConfig({ origins: '*', credentials: true })).toThrow(
      /credentials cannot be enabled with a wildcard origin/,
    );
  });

  it('createCors fails at construction for origins "*" with credentials: true', () => {
    expect(() => createCors({ origins: '*', credentials: true })).toThrow(
      /wildcard origin \('\*'\)/,
    );
  });

  it('accepts origins "*" with credentials unset', () => {
    expect(() => validateCorsConfig({ origins: '*' })).not.toThrow();
  });

  it('accepts origins "*" with credentials: false', () => {
    expect(() => validateCorsConfig({ origins: '*', credentials: false })).not.toThrow();
  });
});

describe('validateCorsConfig — explicit origin list', () => {
  it('accepts a list with credentials unset', () => {
    expect(() => validateCorsConfig({ origins: ['https://a.example'] })).not.toThrow();
  });

  it('accepts a list with credentials: true', () => {
    expect(() =>
      validateCorsConfig({ origins: ['https://a.example'], credentials: true }),
    ).not.toThrow();
  });

  it('accepts a list with credentials: false', () => {
    expect(() =>
      validateCorsConfig({ origins: ['https://a.example'], credentials: false }),
    ).not.toThrow();
  });

  it('rejects an empty or blank origin entry', () => {
    expect(() => validateCorsConfig({ origins: ['https://a.example', '  '] })).toThrow(
      /non-empty string/,
    );
  });
});

describe('validateCorsConfig — dynamic origin function', () => {
  const fn = (o: string) => o.endsWith('.example');

  it('accepts a function with credentials unset', () => {
    expect(() => validateCorsConfig({ origins: fn })).not.toThrow();
  });

  it('accepts a function with credentials: true', () => {
    expect(() => validateCorsConfig({ origins: fn, credentials: true })).not.toThrow();
  });

  it('accepts a function with credentials: false', () => {
    expect(() => validateCorsConfig({ origins: fn, credentials: false })).not.toThrow();
  });
});

describe('validateCorsConfig — other invalid inputs', () => {
  it('rejects a string origin other than "*"', () => {
    expect(() => validateCorsConfig({ origins: 'https://a.example' })).toThrow(
      /origins must be '\*'/,
    );
  });

  it('rejects a negative maxAge', () => {
    expect(() => validateCorsConfig({ origins: ['https://a.example'], maxAge: -1 })).toThrow(
      /maxAge must be a non-negative integer/,
    );
  });

  it('rejects a non-integer maxAge', () => {
    expect(() => validateCorsConfig({ origins: ['https://a.example'], maxAge: NaN })).toThrow(
      /maxAge must be a non-negative integer/,
    );
  });
});

describe('createCors — behaviour per combination', () => {
  it('wildcard + no credentials: wildcard header, no credentials header', async () => {
    const res = await request(makeApp({ origins: '*' }))
      .get('/test')
      .set('Origin', 'https://any.example');
    expect(res.headers['access-control-allow-origin']).toBe('https://any.example');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('wildcard + no Origin header: sends "*" wildcard header', async () => {
    const res = await request(makeApp({ origins: '*' })).get('/test');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('list + credentials: echoes the matched origin with credentials header', async () => {
    const res = await request(
      makeApp({ origins: ['https://a.example'], credentials: true }),
    )
      .get('/test')
      .set('Origin', 'https://a.example');
    expect(res.headers['access-control-allow-origin']).toBe('https://a.example');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('list + credentials: false: echoes origin, no credentials header', async () => {
    const res = await request(
      makeApp({ origins: ['https://a.example'], credentials: false }),
    )
      .get('/test')
      .set('Origin', 'https://a.example');
    expect(res.headers['access-control-allow-origin']).toBe('https://a.example');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('function + credentials: true: echoes accepted origin with credentials header', async () => {
    const res = await request(
      makeApp({ origins: (o) => o === 'https://dyn.example', credentials: true }),
    )
      .get('/test')
      .set('Origin', 'https://dyn.example');
    expect(res.headers['access-control-allow-origin']).toBe('https://dyn.example');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('createCorsFromEnv — wildcard and credentials interaction', () => {
  beforeEach(() => {
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.CORS_CREDENTIALS;
    delete process.env.CORS_MAX_AGE;
  });

  afterEach(() => {
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.CORS_CREDENTIALS;
    delete process.env.CORS_MAX_AGE;
  });

  it('CORS_ALLOWED_ORIGINS=* with CORS_CREDENTIALS unset boots (credentials default off)', async () => {
    process.env.CORS_ALLOWED_ORIGINS = '*';
    const app = express();
    app.use(createCorsFromEnv());
    app.get('/test', (_req, res) => res.json({ ok: true }));
    const res = await request(app).get('/test').set('Origin', 'https://any.example');
    expect(res.headers['access-control-allow-origin']).toBe('https://any.example');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('CORS_ALLOWED_ORIGINS=* with CORS_CREDENTIALS=true fails at startup', () => {
    process.env.CORS_ALLOWED_ORIGINS = '*';
    process.env.CORS_CREDENTIALS = 'true';
    expect(() => createCorsFromEnv()).toThrow(/wildcard origin/);
  });

  it('explicit origin list with CORS_CREDENTIALS unset enables credentials', async () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://a.example';
    const app = express();
    app.use(createCorsFromEnv());
    app.get('/test', (_req, res) => res.json({ ok: true }));
    const res = await request(app).get('/test').set('Origin', 'https://a.example');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('a non-numeric CORS_MAX_AGE fails at startup instead of emitting "NaN"', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://a.example';
    process.env.CORS_MAX_AGE = 'soon';
    expect(() => createCorsFromEnv()).toThrow(/maxAge must be a non-negative integer/);
  });
});
