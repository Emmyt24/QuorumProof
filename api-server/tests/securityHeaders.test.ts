/**
 * Security headers middleware (issue #2118).
 *
 * Asserts the headers on a sample of real routes and on error responses
 * (404 fallback, thrown errors, validation failures), and checks that the
 * docs path receives its own CSP.
 */
import { describe, expect, it } from 'vitest';
import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import {
  API_CONTENT_SECURITY_POLICY,
  DOCS_CONTENT_SECURITY_POLICY,
  HSTS_HEADER_VALUE,
  createSecurityHeaders,
} from '../src/middleware/securityHeaders.js';
import revocationRegistryRouter from '../src/routes/v2/revocationRegistry.js';
import { createAttestorsRouter } from '../src/routes/attestors.js';

function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(createSecurityHeaders());
  app.use(express.json());

  app.get('/ok', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/boom', () => {
    throw new Error('unexpected');
  });
  app.use('/api/v2/revocation-registry', revocationRegistryRouter);
  app.use('/api/attestors', createAttestorsRouter());
  app.use('/api-docs', (_req, res) => {
    res.type('html').send('<html></html>');
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  return app;
}

const app = buildApp();

function expectBaseHeaders(res: request.Response) {
  expect(res.headers['strict-transport-security']).toBe(HSTS_HEADER_VALUE);
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['x-frame-options']).toBe('DENY');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['x-powered-by']).toBeUndefined();
}

describe('security headers middleware (#2118)', () => {
  it('sets the expected header values', () => {
    expect(HSTS_HEADER_VALUE).toBe('max-age=31536000; includeSubDomains');
    expect(API_CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(API_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });

  it('applies to a successful JSON response', async () => {
    const res = await request(app).get('/ok');

    expect(res.status).toBe(200);
    expectBaseHeaders(res);
    expect(res.headers['content-security-policy']).toBe(API_CONTENT_SECURITY_POLICY);
  });

  it('applies to a 404 response from the fallback handler', async () => {
    const res = await request(app).get('/does/not/exist');

    expect(res.status).toBe(404);
    expectBaseHeaders(res);
    expect(res.headers['content-security-policy']).toBe(API_CONTENT_SECURITY_POLICY);
  });

  it('applies to a 500 response from the error handler', async () => {
    const res = await request(app).get('/boom');

    expect(res.status).toBe(500);
    expectBaseHeaders(res);
  });

  it('applies to a real route validation error (400)', async () => {
    const res = await request(app).post('/api/v2/revocation-registry').send({});

    expect(res.status).toBe(400);
    expectBaseHeaders(res);
    expect(res.headers['content-security-policy']).toBe(API_CONTENT_SECURITY_POLICY);
  });

  it('applies to a real route not-found response (404)', async () => {
    const res = await request(app).get('/api/attestors/att_unknown');

    expect(res.status).toBe(404);
    expectBaseHeaders(res);
  });

  it('applies to a real route success response (200)', async () => {
    const res = await request(app).get('/api/v2/revocation-registry');

    expect(res.status).toBe(200);
    expectBaseHeaders(res);
  });

  it('gives the docs path its own CSP that still forbids framing', async () => {
    const res = await request(app).get('/api-docs');

    expect(res.status).toBe(200);
    expectBaseHeaders(res);
    expect(res.headers['content-security-policy']).toBe(DOCS_CONTENT_SECURITY_POLICY);
    expect(DOCS_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });

  it('does not treat a path that merely starts with the docs prefix as docs', async () => {
    const res = await request(app).get('/api-docsx/anything');

    expect(res.headers['content-security-policy']).toBe(API_CONTENT_SECURITY_POLICY);
  });
});
