/**
 * Issue #1312 — Request Validation Middleware
 *
 * Provides a composable, schema-driven validation middleware for Express
 * endpoints.  Uses AJV for JSON Schema validation with coercion and defaults,
 * and supports custom validator functions for complex business-logic checks
 * that cannot be expressed purely in JSON Schema.
 *
 * ## Features
 *
 * 1. **JSON Schema validation** — body, query, and params can each have a
 *    JSON Schema.  Schemas are compiled once at startup and reused across
 *    requests (AJV caches compiled validators internally).
 *
 * 2. **Detailed error responses** — on validation failure the 400 body
 *    includes a `details` array describing every AJV error:
 *    `{ path, keyword, message }`.  This lets API clients surface precise
 *    field-level errors rather than a generic "invalid" message.
 *
 * 3. **Custom validators** — each location (body / query / params) accepts an
 *    optional `custom` function `(data) => true | string | string[]`.
 *    Returning a string (or array of strings) means validation failed; the
 *    string becomes the error message in the 400 response.  This is useful for
 *    cross-field invariants, Stellar address checks, etc.
 *
 * 4. **Field selection** (Issue #1569) — the `?fields=id,status` query
 *    parameter lets clients request only the fields they need, reducing
 *    response size.  See `fieldSelection` / `selectFields` below.
 *
 * ## Usage
 *
 * ```ts
 * import { validate, schemas } from '../middleware/validate.js';
 *
 * router.post(
 *   '/batch',
 *   validate({
 *     body: {
 *       schema: schemas.verifyBatch.body,
 *       custom: (data) => {
 *         const d = data as { credential_ids: number[]; slice_id: number };
 *         if (d.credential_ids.includes(d.slice_id)) {
 *           return 'slice_id must not appear in credential_ids';
 *         }
 *         return true;
 *       },
 *     },
 *   }),
 *   handler,
 * );
 * ```
 *
 * ### Field selection
 *
 * ```ts
 * import { fieldSelection, selectFields } from '../middleware/validate.js';
 *
 * router.get(
 *   '/credentials/:id',
 *   fieldSelection('credential'),
 *   (req, res) => {
 *     const credential = loadCredential(req.params.id);
 *     res.json(selectFields(credential, req, 'credential'));
 *   },
 * );
 * ```
 *
 * The `?fields=` parameter accepts a comma-separated list of field names
 * (e.g. `?fields=id,status`).  Only fields declared in the resource's field
 * schema are selectable; unknown fields produce a 400.  Fields marked
 * `permission` are only selectable when the request carries the matching
 * permission (populated by the RBAC middleware on `req.user.permissions`),
 * otherwise a 403 is returned.  When `?fields=` is omitted the full object is
 * returned unchanged.
 */

import { Request, Response, NextFunction } from 'express';
import { default as AjvLib } from 'ajv';
import { problemJson } from './problemDetails.js';
import { isIP } from 'node:net';

const Ajv = AjvLib as unknown as new (opts: Record<string, unknown>) => {
  compile: (schema: Record<string, unknown>) => AjvValidatorFn;
};
const ajv = new Ajv({ coerceTypes: true, useDefaults: true, removeAdditional: true });
const strictAjv = new Ajv({ coerceTypes: false, useDefaults: true, removeAdditional: true });

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface AjvError {
  schemaPath: string;
  keyword: string;
  message: string;
  data: unknown;
}

interface AjvValidatorFn {
  (data: unknown): boolean;
  errors?: AjvError[];
}

/**
 * A custom validator that runs *after* the JSON Schema check passes.
 *
 * Return `true` to indicate the value is valid.
 * Return a `string` (or `string[]`) to indicate failure; the string(s) become
 * the error message(s) in the 400 response body.
 */
export type CustomValidator = (data: unknown) => true | string | string[];

/**
 * Per-location validation configuration.  You can supply either a plain JSON
 * Schema object (backward-compatible with the previous API) or a richer
 * `LocationConfig` object that also carries a custom validator.
 */
export type LocationSchema = Record<string, unknown>;

export interface LocationConfig {
  /** AJV-compatible JSON Schema for structural validation. */
  schema?: LocationSchema;
  /**
   * Custom validator for business-logic checks.
   * Runs only when the JSON Schema check passes (or when no schema is
   * provided).
   */
  custom?: CustomValidator;
}

export type LocationInput = LocationSchema | LocationConfig;

export type ValidationSchemas = {
  body?: LocationInput;
  query?: LocationInput;
  params?: LocationInput;
};

export interface ValidationOptions {
  coerceTypes?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalise a `LocationInput` to a `LocationConfig`.
 * A plain schema object is wrapped in `{ schema }`.
 */
function normalise(input: LocationInput): LocationConfig {
  if ('schema' in input || 'custom' in input) {
    return input as LocationConfig;
  }
  // Plain JSON Schema object — treat as `{ schema: input }`.
  return { schema: input as LocationSchema };
}

// ---------------------------------------------------------------------------
// Middleware factory
// ---------------------------------------------------------------------------

export function validate(schemas: ValidationSchemas, options: ValidationOptions = {}) {
  type Entry = {
    location: 'body' | 'query' | 'params';
    validator: AjvValidatorFn | null;
    custom: CustomValidator | null;
  };

  const entries: Entry[] = [];

  for (const location of ['body', 'query', 'params'] as const) {
    const input = schemas[location];
    if (!input) continue;

    const cfg = normalise(input);

    const validator = cfg.schema
      ? ((options.coerceTypes === false ? strictAjv : ajv).compile(cfg.schema) as AjvValidatorFn)
      : null;

    entries.push({
      location,
      validator,
      custom: cfg.custom ?? null,
    });
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    for (const { location, validator, custom } of entries) {
      let data: unknown;
      if (location === 'body') data = req.body;
      else if (location === 'query') data = req.query;
      else data = req.params;

      // 1. JSON Schema validation
      if (validator !== null && !validator(data)) {
        const errors = validator.errors ?? [];
        const missing = errors.some((err) => err.keyword === 'required');
        res.status(400).json({
          ...problemJson(400, missing ? 'missing-parameter' : 'validation-failed', 'Validation failed'),
          location,
          details: errors.map((err) => ({
            path: err.schemaPath,
            keyword: err.keyword,
            message: err.message,
          })),
        });
        return;
      }

      // 2. Custom validation (only reached when schema check passes or absent)
      if (custom !== null) {
        const result = custom(data);
        if (result !== true) {
          const messages = Array.isArray(result) ? result : [result];
          res.status(400).json({
            error: 'Validation failed',
            location,
            details: messages.map((message) => ({ path: '#', keyword: 'custom', message })),
          });
          return;
        }
      }
    }

    next();
  };
}

// ---------------------------------------------------------------------------
// Field selection (Issue #1569 — Response Size Optimization)
// ---------------------------------------------------------------------------

/**
 * A single selectable field in a resource's field schema.
 *
 * - `name`       — the response property name.
 * - `permission` — optional permission required to select this field.  When
 *                  set, the request must carry the permission (via the RBAC
 *                  middleware populating `req.user.permissions`) or a 403 is
 *                  returned.
 */
export interface FieldDefinition {
  name: string;
  permission?: string;
}

/**
 * Field schema for a resource: the set of fields that may be selected via
 * `?fields=`.  Fields not listed here are never selectable.
 */
export type FieldSchema = FieldDefinition[];

/**
 * Built-in field schemas, keyed by resource name.  Extend this map as new
 * resources gain field-selection support.
 */
export const fieldSchemas: Record<string, FieldSchema> = {
  credential: [
    { name: 'id' },
    { name: 'status' },
    { name: 'issued_at' },
    { name: 'expires_at' },
    { name: 'subject' },
    { name: 'issuer' },
    { name: 'metadata', permission: 'credentials:read:metadata' },
  ],
  verification: [
    { name: 'id' },
    { name: 'status' },
    { name: 'verified_at' },
    { name: 'credential_id' },
    { name: 'details', permission: 'verifications:read:details' },
  ],
};

/**
 * Parse the `?fields=` query parameter into a list of requested field names.
 * Returns `null` when the parameter is absent (meaning: return all fields).
 */
export function parseFields(raw: unknown): string[] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Array.isArray(raw) ? raw.join(',') : String(raw);
  const fields = value
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
  return fields.length > 0 ? fields : null;
}

/**
 * Extract the permissions granted to the current request.  The RBAC
 * middleware is expected to populate `req.user.permissions` (array of
 * strings).  Absent user/permissions means no permissions.
 */
function requestPermissions(req: Request): string[] {
  const user = (req as Request & { user?: { permissions?: unknown } }).user;
  const perms = user?.permissions;
  return Array.isArray(perms) ? perms.filter((p): p is string => typeof p === 'string') : [];
}

/**
 * Express middleware that validates the `?fields=` query parameter against a
 * resource's field schema and enforces per-field permissions.
 *
 * - Unknown fields → 400.
 * - Fields requiring a permission the request lacks → 403.
 * - Valid selections are stored on `req.selectedFields` for `selectFields`.
 */
export function fieldSelection(resource: string) {
  const schema = fieldSchemas[resource];
  const byName = new Map<string, FieldDefinition>();
  if (schema) {
    for (const field of schema) byName.set(field.name, field);
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const requested = parseFields(req.query.fields);
    if (requested === null) {
      next();
      return;
    }

    if (!schema) {
      res.status(400).json({
        error: 'Validation failed',
        location: 'query',
        details: [{ path: '#/fields', keyword: 'unknownResource', message: `unknown resource '${resource}'` }],
      });
      return;
    }

    const unknown = requested.filter((f) => !byName.has(f));
    if (unknown.length > 0) {
      res.status(400).json({
        error: 'Validation failed',
        location: 'query',
        details: unknown.map((f) => ({
          path: '#/fields',
          keyword: 'unknownField',
          message: `unknown field '${f}' for resource '${resource}'`,
        })),
      });
      return;
    }

    const permissions = requestPermissions(req);
    const forbidden = requested.filter((f) => {
      const perm = byName.get(f)?.permission;
      return perm !== undefined && !permissions.includes(perm);
    });
    if (forbidden.length > 0) {
      res.status(403).json({
        error: 'Forbidden',
        location: 'query',
        details: forbidden.map((f) => ({
          path: '#/fields',
          keyword: 'permission',
          message: `missing permission to select field '${f}'`,
        })),
      });
      return;
    }

    (req as Request & { selectedFields?: string[] }).selectedFields = requested;
    next();
  };
}

/**
 * Filter a response object down to the fields selected on the request.
 *
 * When no `?fields=` selection was made (or `fieldSelection` was not run),
 * the object is returned unchanged.  Only top-level fields are filtered;
 * nested objects are returned whole when their parent field is selected.
 */
export function selectFields<T extends Record<string, unknown>>(
  obj: T,
  req: Request,
  _resource?: string,
): Partial<T> {
  const selected = (req as Request & { selectedFields?: string[] }).selectedFields;
  if (!selected || selected.length === 0) return obj;
  const result: Partial<T> = {};
  for (const field of selected) {
    if (Object.prototype.hasOwnProperty.call(obj, field)) {
      result[field as keyof T] = obj[field as keyof T];
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Built-in custom validators
// ---------------------------------------------------------------------------

/**
 * Checks that a string value looks like a valid Stellar account address
 * (G-address, 56 characters, base32 alphabet).
 *
 * This is a lightweight format check — it does not verify the checksum.
 * Use `@stellar/stellar-sdk`'s `StrKey.isValidEd25519PublicKey` for a
 * rigorous check when the SDK is already in scope.
 */
export function stellarAddressValidator(fieldName: string): CustomValidator {
  const STELLAR_G_ADDRESS = /^G[A-Z2-7]{55}$/;
  return (data) => {
    if (typeof data !== 'object' || data === null) return true;
    const value = (data as Record<string, unknown>)[fieldName];
    if (value === undefined || value === null) return true; // required-ness enforced by schema
    if (typeof value !== 'string' || !STELLAR_G_ADDRESS.test(value)) {
      return `${fieldName} must be a valid Stellar G-address`;
    }
    return true;
  };
}

/**
 * Ensures that an array field has no duplicate values.
 */
export function noDuplicatesValidator(fieldName: string): CustomValidator {
  return (data) => {
    if (typeof data !== 'object' || data === null) return true;
    const arr = (data as Record<string, unknown>)[fieldName];
    if (!Array.isArray(arr)) return true;
    const seen = new Set();
    for (const item of arr) {
      const key = JSON.stringify(item);
      if (seen.has(key)) return `${fieldName} must not contain duplicate values`;
      seen.add(key);
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Credential query filtering (Issue #1563)
// ---------------------------------------------------------------------------

/**
 * Fields that may be used as server-side credential query filters.  Only these
 * fields are accepted; anything else is rejected to prevent unbounded or
 * injection-prone queries.  `credential_type` and `status` are the common,
 * indexed fields.
 */
export const CREDENTIAL_FILTER_FIELDS = ['credential_type', 'status'] as const;

export type CredentialFilterField = (typeof CREDENTIAL_FILTER_FIELDS)[number];

/**
 * Allowed values per filter field.  Values are validated against this map so
 * that only known, safe values reach the query layer.
 */
export const CREDENTIAL_FILTER_VALUES: Record<CredentialFilterField, readonly string[]> = {
  credential_type: ['PE', 'EX', 'AC', 'DE'],
  status: ['active', 'revoked', 'expired', 'pending'],
};

/**
 * A single parsed credential filter, e.g. `{ field: 'credential_type', value: 'PE' }`.
 */
export interface CredentialFilter {
  field: CredentialFilterField;
  value: string;
}

/**
 * Parses and validates credential query filters from a request query object.
 *
 * Supported syntax: `?credential_type=PE&status=active`.  Unknown fields,
 * non-string values, and values outside the allow-list are rejected.
 *
 * Returns `{ filters }` on success or `{ error }` with a human-readable
 * message on failure.  The returned filters are safe to pass to the query
 * layer (parameterised), never interpolated into SQL.
 */
export function parseCredentialFilters(
  query: unknown,
): { filters: CredentialFilter[] } | { error: string } {
  if (typeof query !== 'object' || query === null) {
    return { filters: [] };
  }

  const filters: CredentialFilter[] = [];
  const record = query as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!(CREDENTIAL_FILTER_FIELDS as readonly string[]).includes(key)) {
      return { error: `Unknown filter field: ${key}` };
    }

    const raw = record[key];
    if (typeof raw !== 'string') {
      return { error: `Filter ${key} must be a single string value` };
    }

    const field = key as CredentialFilterField;
    const allowed = CREDENTIAL_FILTER_VALUES[field];
    if (!allowed.includes(raw)) {
      return { error: `Invalid value for ${key}: ${raw}` };
    }

    filters.push({ field, value: raw });
  }

  return { filters };
}

/**
 * Custom validator for the credential query endpoint.  Rejects unknown filter
 * fields and invalid values before the handler runs.
 */
export const credentialFilterValidator: CustomValidator = (data) => {
  const result = parseCredentialFilters(data);
  return 'error' in result ? result.error : true;
};

// ---------------------------------------------------------------------------
// IP / CIDR validation (Issue #2113)
// ---------------------------------------------------------------------------

/** Maximum accepted length for an IP or CIDR string (IPv6 + prefix). */
export const IP_ALLOWLIST_MAX_LENGTH = 64;

/**
 * Parse an IPv4 address into its 32-bit unsigned integer value.
 * Returns `null` when the input is not a valid dotted-quad IPv4 address.
 */
function parseIPv4ToInt(value: string): number | null {
  if (isIP(value) !== 4) return null;
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    result = result * 256 + octet;
  }
  return result >>> 0;
}

/**
 * Parse an IPv6 address into a 128-bit BigInt value.
 * Returns `null` when the input is not a valid IPv6 address.
 */
function parseIPv6ToBigInt(value: string): bigint | null {
  if (isIP(value) !== 6) return null;
  // Strip an embedded IPv4 tail (e.g. ::ffff:192.0.2.1) and convert it to hex groups.
  let address = value;
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4ToInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): string[] =>
    segment.length === 0 ? [] : segment.split(':');

  const head = parseGroups(halves[0]);
  const tailGroups = halves.length === 2 ? parseGroups(halves[1]) : [];
  const missing = 8 - (head.length + tailGroups.length);
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const groups = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'),
    ...tailGroups,
  ];
  if (groups.length !== 8) return null;

  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(parseInt(group, 16));
  }
  return result;
}

/**
 * Validate an IPv4/IPv6 address or CIDR range.
 *
 * Returns `true` when valid, otherwise a human-readable error message.
 * Rejects malformed addresses, prefix lengths outside 0-32 (IPv4) / 0-128
 * (IPv6), and CIDR ranges whose network address is not aligned to the prefix
 * (i.e. reversed or overlong ranges such as `10.0.0.1/8`).
 */
export function validateIpOrCidr(value: unknown): true | string {
  if (typeof value !== 'string') return 'ip must be a string';
  if (value.length === 0) return 'ip must not be empty';
  if (value.length > IP_ALLOWLIST_MAX_LENGTH) {
    return `ip must be at most ${IP_ALLOWLIST_MAX_LENGTH} characters`;
  }
  if (/\s/.test(value)) return 'ip must not contain whitespace';

  const slashIndex = value.indexOf('/');
  if (slashIndex === -1) {
    return isIP(value) !== 0 ? true : 'ip must be a valid IPv4 or IPv6 address';
  }
  if (value.indexOf('/', slashIndex + 1) !== -1) {
    return 'ip must contain at most one CIDR prefix';
  }

  const address = value.slice(0, slashIndex);
  const prefixRaw = value.slice(slashIndex + 1);
  if (!/^\d{1,3}$/.test(prefixRaw)) {
    return 'CIDR prefix must be an integer';
  }
  const prefix = Number(prefixRaw);

  const family = isIP(address);
  if (family === 0) return 'ip must be a valid IPv4 or IPv6 address';

  if (family === 4) {
    if (prefix < 0 || prefix > 32) {
      return 'IPv4 CIDR prefix must be between 0 and 32';
    }
    const addr = parseIPv4ToInt(address);
    if (addr === null) return 'ip must be a valid IPv4 address';
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((addr & mask) >>> 0 !== addr) {
      return 'CIDR range must start at the network address (host bits must be zero)';
    }
    return true;
  }

  if (prefix < 0 || prefix > 128) {
    return 'IPv6 CIDR prefix must be between 0 and 128';
  }
  const addr = parseIPv6ToBigInt(address);
  if (addr === null) return 'ip must be a valid IPv6 address';
  const hostBits = BigInt(128 - prefix);
  const mask = hostBits === 0n ? (1n << 128n) - 1n : ((1n << 128n) - 1n) ^ ((1n << hostBits) - 1n);
  if ((addr & mask) !== addr) {
    return 'CIDR range must start at the network address (host bits must be zero)';
  }
  return true;
}

/**
 * Custom validator for payloads carrying an `ip` field (body or params).
 */
export function ipAllowlistValidator(fieldName = 'ip'): CustomValidator {
  return (data) => {
    if (typeof data !== 'object' || data === null) return true;
    const value = (data as Record<string, unknown>)[fieldName];
    if (value === undefined || value === null) return true; // required-ness enforced by schema
    const result = validateIpOrCidr(value);
    return result === true ? true : `${fieldName}: ${result}`;
  };
}

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

export const schemas = {
  /** Issue #2113 — POST /admin/ip-whitelist body. */
  ipWhitelistAdd: {
    body: {
      schema: {
        type: 'object',
        properties: {
          ip: {
            type: 'string',
            minLength: 1,
            maxLength: IP_ALLOWLIST_MAX_LENGTH,
          },
        },
        required: ['ip'],
        additionalProperties: false,
      },
      custom: ipAllowlistValidator('ip'),
    },
  },

  /** Issue #2113 — DELETE /admin/ip-whitelist/:ip params. */
  ipWhitelistParam: {
    params: {
      schema: {
        type: 'object',
        properties: {
          ip: {
            type: 'string',
            minLength: 1,
            maxLength: IP_ALLOWLIST_MAX_LENGTH,
          },
        },
        required: ['ip'],
        additionalProperties: false,
      },
      custom: ipAllowlistValidator('ip'),
    },
  },
  proofRequestCreate: {
    body: {
      type: 'object',
      properties: {
        credential_id: { type: 'integer', minimum: 1 },
        claim_type: { type: 'string', minLength: 1, maxLength: 64, pattern: '\\S' },
        requester: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
      },
      required: ['credential_id', 'claim_type', 'requester'],
      additionalProperties: false,
    },
  },
  proofRequestParams: {
    params: {
      type: 'object',
      properties: { id: { type: 'string', pattern: '^[a-f0-9]{16}$' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  timeLockPuzzleGenerate: {
    body: {
      type: 'object',
      properties: {
        difficulty: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          default: 'medium',
        },
      },
      additionalProperties: false,
    },
  },

  timeLockPuzzleParams: {
    params: {
      type: 'object',
      required: ['puzzle_id'],
      properties: {
        puzzle_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^puzzle_[A-Za-z0-9_-]+$',
        },
      },
      additionalProperties: false,
    },
  },

  timeLockPuzzleVerify: {
    body: {
      type: 'object',
      required: ['solution'],
      properties: {
        solution: {
          type: 'string',
          minLength: 64,
          maxLength: 64,
          pattern: '^[a-f0-9]{64}$',
        },
      },
      additionalProperties: false,
    },
  },

  verifyBatch: {
    body: {
      type: 'object',
      properties: {
        credential_ids: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          minItems: 1,
          maxItems: 50,
        },
        slice_id: { type: 'integer', minimum: 1 },
      },
      required: ['credential_ids', 'slice_id'],
      additionalProperties: false,
    },
  },

  verifyBatchClaims: {
    body: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              credential_id: { type: 'integer', minimum: 1 },
              claim_type: { type: 'string', minLength: 1, maxLength: 64 },
            },
            required: ['credential_id', 'claim_type'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },

  notificationPreferences: {
    body: {
      type: 'object',
      properties: {
        address: { type: 'string', minLength: 1 },
        email: { type: 'string' },
        phone: { type: 'string' },
        channels: {
          type: 'array',
          items: { type: 'string', enum: ['email', 'sms'] },
          minItems: 1,
        },
        events: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'credential_issued', 'credential_revoked', 'credential_suspended',
              'credential_attested', 'credential_expiring',
            ],
          },
          minItems: 1,
        },
        /** #928: optional per-type filter; 1=Degree, 2=License, 3=Employment */
        credential_type_filters: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
        },
        enabled: { type: 'boolean' },
      },
      required: ['address', 'channels', 'events'],
      additionalProperties: false,
    },
  },

  notificationSend: {
    body: {
      type: 'object',
      properties: {
        address: { type: 'string', minLength: 1 },
        event: {
          type: 'string',
          enum: [
            'credential_issued', 'credential_revoked', 'credential_suspended',
            'credential_attested', 'credential_expiring',
          ],
        },
        credential_id: { type: 'integer', minimum: 1 },
        /** #928: optional credential type for per-type preference filtering */
        credential_type: { type: 'integer', minimum: 1 },
        issuer: { type: 'string' },
        holder: { type: 'string' },
      },
      required: ['address', 'event', 'credential_id'],
      additionalProperties: false,
    },
  },

  analyticsEvent: {
    body: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['issued', 'attested', 'revoked', 'suspended', 'verified'],
        },
        credential_id: { type: 'string', minLength: 1 },
        timestamp: { type: 'string', minLength: 1 },
        issuer: { type: 'string' },
        subject: { type: 'string' },
        attestor: { type: 'string' },
      },
      required: ['type', 'credential_id', 'timestamp'],
      additionalProperties: false,
    },
  },

  auditVerify: {
    body: {
      type: 'object',
      properties: {
        batch_id: { type: 'integer', minimum: 1 },
      },
      required: ['batch_id'],
      additionalProperties: false,
    },
  },
  privilegeMfaChallenge: {
    body: {
      type: 'object',
      properties: { userId: { type: 'string', minLength: 1 } },
      required: ['userId'],
      additionalProperties: false,
    },
  },
  privilegeVerifyMfa: {
    body: {
      type: 'object',
      properties: {
        userId: { type: 'string', minLength: 1 },
        code: { type: 'string', pattern: '^\\d{6}$' },
      },
      required: ['userId', 'code'],
      additionalProperties: false,
    },
  },
  privilegeRequest: {
    body: {
      type: 'object',
      properties: {
        userId: { type: 'string', minLength: 1 },
        newRole: { type: 'string', minLength: 1, maxLength: 64 },
        reason: { type: 'string', maxLength: 1000 },
        approvers: { type: 'array', items: { type: 'string', minLength: 1 } },
      },
      required: ['userId', 'newRole'],
      additionalProperties: false,
    },
  },
  privilegeApproval: {
    body: {
      type: 'object',
      properties: {
        requestId: { type: 'string', minLength: 1 },
        approverId: { type: 'string', minLength: 1 },
      },
      required: ['requestId', 'approverId'],
      additionalProperties: false,
    },
  },
  privilegeRejection: {
    body: {
      type: 'object',
      properties: {
        requestId: { type: 'string', minLength: 1 },
        approverId: { type: 'string', minLength: 1 },
        reason: { type: 'string', maxLength: 1000 },
      },
      required: ['requestId', 'approverId'],
      additionalProperties: false,
    },
  },
  distributedRevocationEntry: {
    body: {
      schema: {
        type: 'object',
        properties: {
          credential_id: { type: 'integer', minimum: 1 },
          revoked_by: { type: 'string', minLength: 1 },
          reason: { type: 'string', maxLength: 1000 },
          locked_until: { type: 'string', minLength: 1 },
        },
        required: ['credential_id', 'revoked_by'],
        additionalProperties: false,
      },
      custom: (data) => {
        if (typeof data !== 'object' || data === null) return true;
        const lockedUntil = (data as Record<string, unknown>).locked_until;
        return lockedUntil === undefined || (typeof lockedUntil === 'string' && Number.isFinite(Date.parse(lockedUntil)))
          ? true
          : 'locked_until must be a valid date';
      },
    },
  },
  distributedRevocationPeer: {
    body: {
      type: 'object',
      properties: {
        peer_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' },
        peer_address: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
      },
      required: ['peer_id', 'peer_address'],
      additionalProperties: false,
    },
  },
  distributedRevocationPeerParams: {
    params: {
      type: 'object',
      properties: { peer_id: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['peer_id'],
      additionalProperties: false,
    },
  },
  distributedRevocationCommit: {
    body: {
      custom: (data) => data === undefined || (
        typeof data === 'object' &&
        data !== null &&
        !Array.isArray(data) &&
        Object.keys(data).length === 0
      ) ? true : 'Request body must be empty',
    },
  },
  atomicSwapInitiate: {
    body: {
      type: 'object',
      properties: {
        initiator_address: { type: 'string', minLength: 1, pattern: '\\S' },
        responder_address: { type: 'string', minLength: 1, pattern: '\\S' },
        initiator_credential_id: { type: 'integer', minimum: 1 },
        responder_credential_id: { type: 'integer', minimum: 1 },
      },
      required: [
        'initiator_address',
        'responder_address',
        'initiator_credential_id',
        'responder_credential_id',
      ],
      additionalProperties: false,
    },
  },
  atomicSwapLock: {
    body: {
      type: 'object',
      properties: { participant_address: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['participant_address'],
      additionalProperties: false,
    },
  },
  atomicSwapComplete: {
    body: {
      type: 'object',
      properties: {
        initiator_signature: { type: 'string', minLength: 1 },
        responder_signature: { type: 'string', minLength: 1 },
      },
      required: ['initiator_signature', 'responder_signature'],
      additionalProperties: false,
    },
  },
  atomicSwapCancel: {
    body: {
      type: 'object',
      properties: { canceller_address: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['canceller_address'],
      additionalProperties: false,
    },
  },
  atomicSwapIdParams: {
    params: {
      type: 'object',
      properties: { swap_id: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['swap_id'],
      additionalProperties: false,
    },
  },
  passwordlessStart: {
    body: {
      type: 'object',
      properties: {
        email: { type: 'string', minLength: 3, maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+$' },
      },
      required: ['email'],
      additionalProperties: false,
    },
  },
  passwordlessVerify: {
    body: {
      type: 'object',
      properties: { token: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
      required: ['token'],
      additionalProperties: false,
    },
  },
  webAuthnStart: {
    body: {
      type: 'object',
      properties: { user_id: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['user_id'],
      additionalProperties: false,
    },
  },
  webAuthnRegistrationVerify: {
    body: {
      type: 'object',
      properties: {
        challenge: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        credential_id: { type: 'string', minLength: 1, maxLength: 1024 },
        public_key: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+$' },
        client_data_json: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' },
        user_id: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: ['challenge', 'credential_id', 'public_key', 'client_data_json', 'user_id'],
      additionalProperties: false,
    },
  },
  webAuthnAuthenticationVerify: {
    body: {
      type: 'object',
      properties: {
        challenge: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        credential_id: { type: 'string', minLength: 1, maxLength: 1024 },
        client_data_json: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' },
        authenticator_data: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' },
        signature: { type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' },
        sign_count: { type: 'integer', minimum: 0 },
        user_id: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: [
        'challenge',
        'credential_id',
        'client_data_json',
        'authenticator_data',
        'signature',
        'sign_count',
        'user_id',
      ],
      additionalProperties: false,
    },
  },

  apiKeyCreate: {
    body: {
      schema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 256 },
        },
        required: ['name'],
        additionalProperties: false,
      },
      custom: (data) => {
        if (typeof data !== 'object' || data === null) return true;
        const name = (data as { name?: unknown }).name;
        return typeof name === 'string' && name.trim().length > 0
          ? true
          : 'name is required and must be a non-empty string';
      },
    },
  },

  apiKeyRotate: {
    params: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['id'],
      additionalProperties: false,
    },
    body: {
      custom: (data) => {
        if (data === undefined || data === null) return true;
        if (typeof data !== 'object' || Array.isArray(data)) {
          return 'body must be an object';
        }
        const body = data as { gracePeriodMs?: unknown };
        if ('gracePeriodMs' in body) {
          const value = body.gracePeriodMs;
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            return 'gracePeriodMs must be a positive number';
          }
        }
        return true;
      },
    },
  },

  apiKeyRevoke: {
    params: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, pattern: '\\S' } },
      required: ['id'],
      additionalProperties: false,
    },
  },

  oauth2Callback: {
    body: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['google', 'microsoft', 'github'] },
        code: { type: 'string', minLength: 1, pattern: '\\S' },
        stellarAddress: { type: 'string', minLength: 1, pattern: '\\S' },
        signature: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: ['provider', 'code', 'stellarAddress', 'signature'],
      additionalProperties: false,
    },
  },
  credentialTierAdvance: {
    params: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[1-9]\\d*$' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    body: {
      custom: (data) => data === undefined || (
        typeof data === 'object' &&
        data !== null &&
        !Array.isArray(data) &&
        Object.keys(data).length === 0
      ) ? true : 'Request body must be empty',
    },
  },
  credentialTierPoints: {
    params: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[1-9]\\d*$' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    body: {
      type: 'object',
      properties: {
        points: { type: 'number', exclusiveMinimum: 0 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
      },
      required: ['points'],
      additionalProperties: false,
    },
  },
  bulkOperations: {
    body: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1 },
              type: { type: 'string' },
              args: { type: 'object', additionalProperties: true },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['operations'],
      additionalProperties: false,
    },
  },
  sybilRecordEvent: {
    body: {
      type: 'object',
      properties: {
        address: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: ['address'],
      additionalProperties: false,
    },
  },
  sybilDismissAlert: {
    params: {
      type: 'object',
      properties: {
        alert_id: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: ['alert_id'],
      additionalProperties: false,
    },
    body: {
      custom: (data) =>
        data === undefined ||
        (typeof data === 'object' &&
          data !== null &&
          !Array.isArray(data) &&
          Object.keys(data).length === 0)
          ? true
          : 'Request body must be empty',
    },
  },
  holderAttestationChallenge: {
    body: {
      type: 'object',
      properties: {
        holder_address: { type: 'string', pattern: '^G[A-Z2-7]{55}$' },
      },
      required: ['holder_address'],
      additionalProperties: false,
    },
  },
  holderAttestationVerify: {
    body: {
      type: 'object',
      properties: {
        challenge_id: { type: 'string', minLength: 1, pattern: '\\S' },
        holder_address: { type: 'string', pattern: '^G[A-Z2-7]{55}$' },
        signature: { type: 'string', minLength: 1, pattern: '\\S' },
      },
      required: ['challenge_id', 'holder_address', 'signature'],
      additionalProperties: false,
    },
  },

  /** Issue #2114 — POST /dashboard/disputes body. */
  dashboardDisputeCreate: {
    body: {
      type: 'object',
      properties: {
        credential_id: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' },
        reason: { type: 'string', minLength: 1, maxLength: 2000, pattern: '\\S' },
        description: { type: 'string', maxLength: 4000 },
        evidence: { type: 'string', maxLength: 4000 },
        contact_email: { type: 'string', maxLength: 254 },
      },
      required: ['credential_id', 'reason'],
      additionalProperties: false,
    },
  },

  /** Issue #2114 — POST /dashboard/access-log body. */
  dashboardAccessLogCreate: {
    body: {
      type: 'object',
      properties: {
        action: { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' },
        resource: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' },
        resource_id: { type: 'string', maxLength: 256 },
        actor: { type: 'string', maxLength: 256 },
        ip_address: { type: 'string', maxLength: IP_ALLOWLIST_MAX_LENGTH },
        user_agent: { type: 'string', maxLength: 512 },
        status: { type: 'string', maxLength: 64 },
        details: { type: 'string', maxLength: 2000 },
        timestamp: { type: 'string', maxLength: 64 },
      },
      required: ['action', 'resource'],
      additionalProperties: false,
    },
  },
};
export default validate;
