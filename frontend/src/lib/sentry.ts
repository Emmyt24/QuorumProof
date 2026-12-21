/**
 * Sentry error tracking integration for QuorumProof.
 * Initialise once at app startup. No-ops gracefully when DSN is absent (dev/test).
 */

import * as Sentry from '@sentry/react';

export type ErrorCategory =
  | 'wallet'
  | 'contract'
  | 'network'
  | 'credential'
  | 'ui'
  | 'unknown';

const REDACTED_ADDRESS = '[REDACTED_ADDRESS]';
const REDACTED_ID = '[REDACTED_ID]';

/** Stellar strkey account (G...) or contract (C...) address: 56 base32 characters. */
const STELLAR_ADDRESS_PATTERN = /\b[GC][A-Z2-7]{55}\b/g;
/** Hex-style address or credential ID (0x-prefixed, at least 16 alphanumerics). */
const HEX_ID_PATTERN = /\b0x[0-9a-zA-Z]{16,}\b/g;

/**
 * Remove address-like strings and credential IDs from a single string.
 */
export function scrubString(value: string): string {
  return value
    .replace(STELLAR_ADDRESS_PATTERN, REDACTED_ADDRESS)
    .replace(HEX_ID_PATTERN, REDACTED_ID);
}

function scrubValue<T>(value: T, seen: WeakSet<object>): T {
  if (typeof value === 'string') {
    return scrubString(value) as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value as object)) {
    return value;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, seen)) as unknown as T;
  }
  if (value instanceof Date) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = scrubValue(inner, seen);
  }
  return out as T;
}

/**
 * Scrub every string in a Sentry event (message, exception, tags, extras,
 * breadcrumbs, request data) so no address or credential ID leaves the browser.
 * Used as Sentry's `beforeSend` hook.
 */
export function scrubSentryEvent<T>(event: T): T {
  return scrubValue(event, new WeakSet<object>());
}

export function initSentry(): void {
  // Error reporting is disabled in development, even if a DSN is configured.
  if (import.meta.env.DEV) return;

  const dsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;
  if (!dsn || !dsn.trim()) return; // silently skip when DSN is not configured

  Sentry.init({
    dsn,
    environment: (import.meta.env.VITE_STELLAR_NETWORK as string) ?? 'production',
    tracesSampleRate: 0.2,
    sendDefaultPii: false,
    integrations: [Sentry.browserTracingIntegration()],
    beforeSend: (event) => scrubSentryEvent(event),
  });
}

/**
 * Capture an error with an optional category tag and extra context.
 */
export function captureError(
  error: unknown,
  category: ErrorCategory = 'unknown',
  extras?: Record<string, unknown>,
): void {
  const err = error instanceof Error ? error : new Error(String(error));

  Sentry.withScope((scope) => {
    scope.setTag('category', category);
    if (extras) scope.setExtras(extras);
    Sentry.captureException(err);
  });

  // Always mirror to console so local development isn't silenced
  console.error(`[QuorumProof:${category}]`, err, extras ?? '');
}
