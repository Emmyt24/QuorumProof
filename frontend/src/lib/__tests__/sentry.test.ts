import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentryMock = vi.hoisted(() => ({
  init: vi.fn(),
  browserTracingIntegration: vi.fn(() => ({ name: 'BrowserTracing' })),
  withScope: vi.fn((cb: (scope: { setTag: () => void; setExtras: () => void }) => void) =>
    cb({ setTag: () => {}, setExtras: () => {} }),
  ),
  captureException: vi.fn(),
}));

vi.mock('@sentry/react', () => sentryMock);

import {
  initSentry,
  scrubSentryEvent,
  scrubString,
} from '../sentry';

const VALID_DSN = 'https://public@o0.ingest.sentry.io/1';
const G_ADDRESS = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW';
const C_ADDRESS = 'CABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW';

describe('Sentry integration (#2164)', () => {
  beforeEach(() => {
    sentryMock.init.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('initSentry configuration', () => {
    it('reads the DSN from VITE_SENTRY_DSN and initialises Sentry outside development', () => {
      vi.stubEnv('DEV', false);
      vi.stubEnv('VITE_SENTRY_DSN', VALID_DSN);

      initSentry();

      expect(sentryMock.init).toHaveBeenCalledTimes(1);
      expect(sentryMock.init.mock.calls[0][0]).toMatchObject({ dsn: VALID_DSN });
    });

    it('does not initialise Sentry when the DSN is missing', () => {
      vi.stubEnv('DEV', false);
      vi.stubEnv('VITE_SENTRY_DSN', '');

      initSentry();

      expect(sentryMock.init).not.toHaveBeenCalled();
    });

    it('does not initialise Sentry when the DSN is only whitespace', () => {
      vi.stubEnv('DEV', false);
      vi.stubEnv('VITE_SENTRY_DSN', '   ');

      initSentry();

      expect(sentryMock.init).not.toHaveBeenCalled();
    });

    it('does not report errors in development, even with a DSN configured', () => {
      vi.stubEnv('DEV', true);
      vi.stubEnv('VITE_SENTRY_DSN', VALID_DSN);

      initSentry();

      expect(sentryMock.init).not.toHaveBeenCalled();
    });

    it('registers a beforeSend hook that scrubs events and disables default PII', () => {
      vi.stubEnv('DEV', false);
      vi.stubEnv('VITE_SENTRY_DSN', VALID_DSN);

      initSentry();

      const options = sentryMock.init.mock.calls[0][0];
      expect(options.sendDefaultPii).toBe(false);
      expect(typeof options.beforeSend).toBe('function');

      const event = { message: `failed for ${G_ADDRESS}` };
      expect(options.beforeSend(event)).toEqual({
        message: 'failed for [REDACTED_ADDRESS]',
      });
    });
  });

  describe('scrubString', () => {
    it('redacts Stellar account (G...) addresses', () => {
      expect(scrubString(`account ${G_ADDRESS} rejected`)).toBe(
        'account [REDACTED_ADDRESS] rejected',
      );
    });

    it('redacts Stellar contract (C...) addresses', () => {
      expect(scrubString(C_ADDRESS)).toBe('[REDACTED_ADDRESS]');
    });

    it('redacts hex-style addresses and credential IDs', () => {
      expect(scrubString('subject 0x742d35Cc6634C0532925a3b844Bc9e7595f42D74')).toBe(
        'subject [REDACTED_ID]',
      );
      expect(scrubString('credential 0x1a2b3c4d5e6f7a8b9c0d')).toBe(
        'credential [REDACTED_ID]',
      );
    });

    it('leaves ordinary text and short identifiers untouched', () => {
      const text = 'Network timeout while calling get_credential_count (id 0x12)';
      expect(scrubString(text)).toBe(text);
    });
  });

  describe('scrubSentryEvent', () => {
    it('scrubs nested exception, tags, extras and breadcrumb strings', () => {
      const event = {
        exception: {
          values: [{ type: 'Error', value: `bad address ${G_ADDRESS}` }],
        },
        tags: { category: 'credential' },
        extra: { credentialId: '0x1a2b3c4d5e6f7a8b9c0d', nested: [C_ADDRESS] },
        breadcrumbs: [{ message: `sent to ${G_ADDRESS}` }],
      };

      const scrubbed = scrubSentryEvent(event);

      expect(JSON.stringify(scrubbed)).not.toContain(G_ADDRESS);
      expect(JSON.stringify(scrubbed)).not.toContain(C_ADDRESS);
      expect(JSON.stringify(scrubbed)).not.toContain('0x1a2b3c4d5e6f7a8b9c0d');
      expect(scrubbed.tags.category).toBe('credential');
      expect(scrubbed.extra.credentialId).toBe('[REDACTED_ID]');
    });

    it('does not mutate the original event', () => {
      const event = { message: G_ADDRESS };
      scrubSentryEvent(event);
      expect(event.message).toBe(G_ADDRESS);
    });

    it('handles circular references without recursing forever', () => {
      const event: Record<string, unknown> = { message: G_ADDRESS };
      event.self = event;

      const scrubbed = scrubSentryEvent(event) as Record<string, unknown>;

      expect(scrubbed.message).toBe('[REDACTED_ADDRESS]');
    });

    it('passes through non-string primitives and dates unchanged', () => {
      const date = new Date('2024-01-01T00:00:00Z');
      const scrubbed = scrubSentryEvent({ count: 3, ok: true, at: date, empty: null });

      expect(scrubbed).toEqual({ count: 3, ok: true, at: date, empty: null });
      expect(scrubbed.at).toBe(date);
    });
  });
});
