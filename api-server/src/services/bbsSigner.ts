/**
 * BBS+ signer client (Issues #2184, #2185).
 *
 * The BBS+ signing and selective-disclosure core lives in the Rust crate
 * `contracts/bbs_plus_v1`. Rather than re-implementing it in TypeScript, the
 * api-server runs its `bbs_signer` binary (built with `--features cli`) and
 * talks to it over stdio: one JSON request in, one JSON response out.
 *
 * Configuration:
 *   BBS_SIGNER_BIN         absolute path to the built `bbs_signer` binary
 *   BBS_ISSUER_SECRET_KEY  issuer secret key, 32 bytes as 64 hex characters
 *
 * When either variable is missing the signer is "not configured". Callers
 * must refuse the operation in that case; there is no fallback signature.
 *
 * The secret key is handed to the child process through its environment and
 * never through argv, logs, or responses.
 */

import { spawn } from 'node:child_process';
import { logger } from './logger.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const SECRET_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

/** Raised when the signer is missing or misconfigured. Routes map this to 503. */
export class BbsSignerNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BbsSignerNotConfiguredError';
  }
}

/** Raised when the signer runs but fails (bad input, crash, timeout). */
export class BbsSignerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BbsSignerError';
  }
}

export interface BbsSignerConfig {
  binPath: string;
  secretKeyHex: string;
  timeoutMs: number;
}

export interface BbsSignResult {
  /** 112-byte BBS+ signature. */
  signature: Buffer;
  /** Hex-encoded 96-byte G2 issuer public key. */
  publicKey: string;
}

export interface BbsPresentInput {
  contextId: string;
  publicKey: string;
  signature: Buffer;
  messages: string[];
  disclosedIndices: number[];
  presentationContext: string;
}

export interface BbsVerifyPresentationInput {
  contextId: string;
  publicKey: string;
  proof: Buffer;
  presentationContext: string;
  messageCount: number;
  disclosed: Array<{ index: number; value: string }>;
}

export interface BbsVerifySignatureInput {
  contextId: string;
  publicKey: string;
  signature: Buffer;
  messages: string[];
}

/**
 * Read signer configuration from the environment.
 * Returns null when unset. Throws when set but malformed, so a bad key is
 * never silently treated as "no signer".
 */
export function loadBbsSignerConfig(env: NodeJS.ProcessEnv = process.env): BbsSignerConfig | null {
  const binPath = env.BBS_SIGNER_BIN?.trim();
  const secretKeyHex = env.BBS_ISSUER_SECRET_KEY?.trim();
  if (!binPath && !secretKeyHex) return null;
  if (!binPath) {
    throw new BbsSignerNotConfiguredError('BBS_SIGNER_BIN is not set');
  }
  if (!secretKeyHex) {
    throw new BbsSignerNotConfiguredError('BBS_ISSUER_SECRET_KEY is not set');
  }
  if (!SECRET_KEY_PATTERN.test(secretKeyHex)) {
    throw new BbsSignerNotConfiguredError('BBS_ISSUER_SECRET_KEY must be 32 bytes of hex');
  }
  return { binPath, secretKeyHex, timeoutMs: DEFAULT_TIMEOUT_MS };
}

/** Run one request against the signer binary and return its parsed response. */
export function runBbsSigner(
  config: BbsSignerConfig,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.binPath, [], {
      // Minimal environment: only the secret the binary needs.
      env: { BBS_ISSUER_SECRET_KEY: config.secretKeyHex },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new BbsSignerError('BBS+ signer timed out')));
    }, config.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    // stderr is drained so a chatty binary cannot block on a full pipe. It is
    // not logged: it could echo request material.
    child.stderr.resume();

    child.on('error', (err) => {
      finish(() => reject(new BbsSignerError(`BBS+ signer failed to start: ${err.message}`)));
    });

    child.on('close', (code) => {
      finish(() => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(stdout) as Record<string, unknown>;
        } catch {
          reject(new BbsSignerError('BBS+ signer returned invalid output'));
          return;
        }
        if (code !== 0 || typeof parsed.error === 'string') {
          const detail = typeof parsed.error === 'string' ? parsed.error : `exit code ${code}`;
          reject(new BbsSignerError(`BBS+ signer rejected the request: ${detail}`));
          return;
        }
        resolve(parsed);
      });
    });

    child.stdin.on('error', () => {
      // The process may exit before reading stdin; the close handler reports it.
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * Client for the configured signer. All methods reject with
 * BbsSignerError when the binary fails.
 */
export class BbsSigner {
  private publicKeyPromise: Promise<string> | null = null;

  constructor(private readonly config: BbsSignerConfig) {}

  /** The issuer public key derived from the configured secret. Cached. */
  issuerPublicKey(): Promise<string> {
    if (!this.publicKeyPromise) {
      this.publicKeyPromise = runBbsSigner(this.config, { op: 'public_key' }).then((res) => {
        return requireString(res, 'public_key');
      });
      // Do not cache a failure; the next call should retry.
      this.publicKeyPromise.catch(() => {
        this.publicKeyPromise = null;
      });
    }
    return this.publicKeyPromise;
  }

  async sign(contextId: string, messages: string[]): Promise<BbsSignResult> {
    const res = await runBbsSigner(this.config, { op: 'sign', context_id: contextId, messages });
    return {
      signature: Buffer.from(requireString(res, 'signature'), 'hex'),
      publicKey: requireString(res, 'public_key'),
    };
  }

  async present(input: BbsPresentInput): Promise<Buffer> {
    const res = await runBbsSigner(this.config, {
      op: 'present',
      context_id: input.contextId,
      public_key: input.publicKey,
      signature: input.signature.toString('hex'),
      messages: input.messages,
      disclosed_indices: input.disclosedIndices,
      presentation_context: input.presentationContext,
    });
    return Buffer.from(requireString(res, 'proof'), 'hex');
  }

  async verifyPresentation(input: BbsVerifyPresentationInput): Promise<boolean> {
    const res = await runBbsSigner(this.config, {
      op: 'verify',
      context_id: input.contextId,
      public_key: input.publicKey,
      proof: input.proof.toString('hex'),
      presentation_context: input.presentationContext,
      message_count: input.messageCount,
      disclosed: input.disclosed,
    });
    return res.valid === true;
  }

  async verifySignature(input: BbsVerifySignatureInput): Promise<boolean> {
    const res = await runBbsSigner(this.config, {
      op: 'verify_signature',
      context_id: input.contextId,
      public_key: input.publicKey,
      signature: input.signature.toString('hex'),
      messages: input.messages,
    });
    return res.valid === true;
  }
}

function requireString(res: Record<string, unknown>, field: string): string {
  const value = res[field];
  if (typeof value !== 'string') {
    throw new BbsSignerError(`BBS+ signer response is missing ${field}`);
  }
  return value;
}

let cached: { key: string; signer: BbsSigner } | null = null;

/**
 * The process-wide signer, or null when not configured. Reads the environment
 * on each call so configuration changes (and tests) take effect without a
 * restart. Throws BbsSignerNotConfiguredError when the variables are malformed.
 */
export function getBbsSigner(env: NodeJS.ProcessEnv = process.env): BbsSigner | null {
  const config = loadBbsSignerConfig(env);
  if (!config) {
    cached = null;
    return null;
  }
  const key = `${config.binPath}\0${config.secretKeyHex}`;
  if (!cached || cached.key !== key) {
    logger.info('BBS+ signer configured', { binPath: config.binPath });
    cached = { key, signer: new BbsSigner(config) };
  }
  return cached.signer;
}
