/**
 * Security headers middleware (issue #2118).
 *
 * Sets defensive HTTP response headers on every response, including error
 * responses, so JSON API output is not served without browser protections.
 *
 * Headers set on every response:
 *   Strict-Transport-Security: max-age=31536000; includeSubDomains
 *   X-Content-Type-Options: nosniff
 *   X-Frame-Options: DENY
 *   Referrer-Policy: no-referrer
 *   Content-Security-Policy: default-src 'none'; frame-ancestors 'none'
 *
 * The API docs (Swagger UI, under /api-docs) need inline scripts, inline
 * styles and data: images to render, so they receive a documented, narrower
 * CSP. frame-ancestors 'none' still applies there.
 *
 * Dependency-free on purpose: helmet is not a dependency of this server.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';

export const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';

/** CSP for JSON API responses. Nothing may load, and the response cannot be framed. */
export const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";

/** CSP for the interactive API docs (Swagger UI / ReDoc). */
export const DOCS_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

export interface SecurityHeadersOptions {
  /** Path prefixes that receive the docs CSP instead of the API CSP. */
  docsPathPrefixes?: string[];
}

const DEFAULT_DOCS_PREFIXES = ['/api-docs'];

function isDocsPath(path: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function createSecurityHeaders(options: SecurityHeadersOptions = {}): RequestHandler {
  const docsPrefixes = options.docsPathPrefixes ?? DEFAULT_DOCS_PREFIXES;

  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Strict-Transport-Security', HSTS_HEADER_VALUE);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      isDocsPath(req.path, docsPrefixes) ? DOCS_CONTENT_SECURITY_POLICY : API_CONTENT_SECURITY_POLICY,
    );
    next();
  };
}

/** Default instance used by the API server. */
export const securityHeaders = createSecurityHeaders();
