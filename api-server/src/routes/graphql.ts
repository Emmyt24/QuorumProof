import { Router, Request, Response } from 'express';
import type { simulateCall as SimulateCallType } from '../soroban.js';
import { getPool } from '../db.js';
import { GraphQLResolvers } from '../services/graphqlResolvers.js';
import { graphqlComplexity, maxGraphqlDepth } from '../services/graphqlSchema.js';
import { validate } from '../middleware/validate.js';

const DEFAULT_MAX_OPERATION_SIZE = 16_384;

import {
  createDefaultGraphqlSubscriptionStore,
  type GraphQLSubscriptionStore,
} from '../services/graphqlSubscriptions.js';

export type SorobanClient = {
  simulateCall: typeof SimulateCallType;
  u64Val: (n: number | bigint) => ReturnType<typeof SimulateCallType>;
  u32Val: (n: number) => ReturnType<typeof SimulateCallType>;
  addressVal: (a: string) => ReturnType<typeof SimulateCallType>;
};

function serializeBigInt(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(serializeBigInt);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, serializeBigInt(v)])
    );
  }
  return value;
}

// Minimal introspection schema returned for __schema queries
const SCHEMA_DESCRIPTION = {
  types: [
    {
      name: 'Query',
      kind: 'OBJECT',
      fields: [
        { name: 'credential', description: 'Fetch a single credential by ID' },
        { name: 'credentials', description: 'Fetch multiple credentials by IDs' },
        { name: 'slice', description: 'Fetch a quorum slice by ID' },
        { name: 'credentialCount', description: 'Total number of credentials' },
        { name: 'attestorReputation', description: 'Reputation score for an attestor address' },
        { name: 'credentialTier', description: 'Fetch tier information for a credential' },
        { name: 'credentialRewards', description: 'Fetch reward balance for a credential' },
        { name: 'tierRequirements', description: 'Fetch tier advancement requirements' },
        { name: 'redemptionRequests', description: 'Fetch redemption requests for a credential' },
      ],
    },
    { name: 'Credential', kind: 'OBJECT' },
    { name: 'Slice', kind: 'OBJECT' },
    { name: 'AttestorReputation', kind: 'OBJECT' },
    { name: 'CredentialTier', kind: 'OBJECT' },
    { name: 'CredentialRewards', kind: 'OBJECT' },
    { name: 'TierRequirement', kind: 'OBJECT' },
    { name: 'RedemptionRequest', kind: 'OBJECT' },
  ],
};

type GraphQLVariables = Record<string, unknown>;


async function resolveTierRequirements(
  _args: GraphQLVariables,
): Promise<unknown[]> {
  try {
    const pool = getPool();
    const result = await pool.query(
      `SELECT tier, min_points, min_attestations, min_age_days
       FROM tier_requirements ORDER BY min_points ASC`
    );
    return result.rows;
  } catch {
    return [];
  }
}

async function resolveRedemptionRequests(
  args: GraphQLVariables,
): Promise<unknown[]> {
  const id = args['id'];
  if (!id) throw new Error('redemptionRequests requires id argument');

  try {
    const pool = getPool();
    const limit = Math.min(parseInt(String(args['limit'] ?? '50'), 10), 100);

    const result = await pool.query(
      `SELECT id, credential_id, amount, destination_address, status, submitted_at, processed_at
       FROM redemption_requests WHERE credential_id = $1
       ORDER BY submitted_at DESC LIMIT $2`,
      [id, limit]
    );

    return result.rows;
  } catch {
    return [];
  }
}

// Simple operation parser: extracts top-level field selections and their arguments
// Handles patterns like:  fieldName(arg: value) { ... }  and  fieldName
function parseOperations(query: string): Array<{
  alias: string | null;
  field: string;
  args: GraphQLVariables;
}> {
  const ops: Array<{ alias: string | null; field: string; args: GraphQLVariables }> = [];

  // Strip comments and collapse whitespace
  const stripped = query.replace(/#[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();

  // Remove outer query/mutation wrapper if present
  const bodyMatch = stripped.match(/^(?:query|mutation)\s*\w*\s*\{([\s\S]*)\}$/) ??
    stripped.match(/^\{([\s\S]*)\}$/);
  const body = bodyMatch ? bodyMatch[1] : stripped;

  // Match: [alias:] fieldName [(args)] [{...}]
  const pattern = /(\w+)\s*:\s*(\w+)\s*(?:\(([^)]*)\))?|(\w+)\s*(?:\(([^)]*)\))?(?=\s*\{|\s*\w|\s*$)/g;
  let m: RegExpExecArray | null;

  while ((m = pattern.exec(body)) !== null) {
    const hasAlias = !!m[1];
    const alias = hasAlias ? m[1] : null;
    const field = hasAlias ? m[2] : m[4];
    const rawArgs = hasAlias ? (m[3] ?? '') : (m[5] ?? '');

    if (!field || field === 'on') continue;

    // Parse args: key: value pairs (strings, numbers, arrays of quoted strings/numbers)
    const args: GraphQLVariables = {};
    const argPattern = /(\w+)\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*'|\d+|true|false|null)/g;
    let am: RegExpExecArray | null;
    while ((am = argPattern.exec(rawArgs)) !== null) {
      const key = am[1];
      const raw = am[2];
      if (raw.startsWith('[')) {
        // Parse array
        const items = raw
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
        args[key] = items;
      } else if (raw.startsWith('"') || raw.startsWith("'")) {
        args[key] = raw.slice(1, -1);
      } else if (raw === 'true') {
        args[key] = true;
      } else if (raw === 'false') {
        args[key] = false;
      } else if (raw === 'null') {
        args[key] = null;
      } else {
        args[key] = parseFloat(raw);
      }
    }

    ops.push({ alias, field, args });
  }

  return ops;
}

export function createGraphqlRouter(
  soroban: SorobanClient,
  subscriptionStore: GraphQLSubscriptionStore = createDefaultGraphqlSubscriptionStore(),
) {
  const router = Router();
  const maxDepth = parseInt(process.env.GRAPHQL_MAX_DEPTH ?? '8', 10);
  const maxComplexity = parseInt(process.env.GRAPHQL_MAX_COMPLEXITY ?? '100', 10);
  const parsedMaxOperationSize = parseInt(
    process.env.GRAPHQL_MAX_OPERATION_SIZE ?? String(DEFAULT_MAX_OPERATION_SIZE),
    10,
  );
  const maxOperationSize =
    Number.isFinite(parsedMaxOperationSize) && parsedMaxOperationSize > 0
      ? parsedMaxOperationSize
      : DEFAULT_MAX_OPERATION_SIZE;

  const graphqlOperationValidation = validate(
    {
      body: {
        schema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              minLength: 1,
              maxLength: maxOperationSize,
              pattern: '\\S',
            },
            variables: {
              type: 'object',
              additionalProperties: true,
            },
            operationName: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
        custom: (data) => {
          const payloadBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
          if (payloadBytes > maxOperationSize) {
            return `GraphQL operation size ${payloadBytes} exceeds maximum allowed size of ${maxOperationSize} bytes`;
          }
          return true;
        },
      },
    },
    { coerceTypes: false },
  );

  const subscriptionIdValidation = validate(
    {
      params: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '\\S',
          },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    { coerceTypes: false },
  );

  /**
   * POST /api/graphql
   * #1604 — GraphQL endpoint for batch queries with federation support.
   * Body: { query: string, variables?: object }
   *
   * Supported top-level fields:
   *   credential(id: ID)
   *   credentials(ids: [ID])
   *   credentialsByIssuer(issuer: String!)
   *   slice(id: ID)
   *   credentialCount
   *   attestorReputation(address: String)
   *   credentialTier(credentialId: ID!)
   *   credentialRewards(credentialId: ID!, status: String)
   *   rewardsSummary(credentialId: ID!)
   *   searchCredentials(query: String!)
   *   tierStats
   */
  router.post('/', graphqlOperationValidation, async (req: Request, res: Response) => {
    const startTime = Date.now();
    const { query, variables } = req.body as { query: string; variables?: GraphQLVariables };

    const depth = maxGraphqlDepth(query);
    if (Number.isFinite(maxDepth) && depth > maxDepth) {
      res.status(400).json({ errors: [{ message: `query depth ${depth} exceeds max depth ${maxDepth}` }] });
      return;
    }

    const complexity = graphqlComplexity(query);
    if (Number.isFinite(maxComplexity) && complexity > maxComplexity) {
      res.status(400).json({
        errors: [{ message: `query complexity ${complexity} exceeds max complexity ${maxComplexity}` }],
      });
      return;
    }

    const vars: GraphQLVariables = variables ?? {};

    // Handle introspection queries
    if (query.includes('__schema') || query.includes('__type')) {
      res.json({
        data: {
          __schema: {
            types: [
              { name: 'Query', kind: 'OBJECT', description: 'Root query type' },
              { name: 'Mutation', kind: 'OBJECT', description: 'Root mutation type' },
              { name: 'Credential', kind: 'OBJECT' },
              { name: 'CredentialTier', kind: 'OBJECT' },
              { name: 'Reward', kind: 'OBJECT' },
              { name: 'TierStatistic', kind: 'OBJECT' },
            ],
          },
        },
      });
      return;
    }

    const operations = parseOperations(query);
    if (operations.length === 0) {
      res.status(400).json({ errors: [{ message: 'No recognizable fields in query' }] });
      return;
    }

    const data: Record<string, unknown> = {};
    const errors: Array<{ message: string; path: string }> = [];
    const resolvers = new GraphQLResolvers({ soroban, startTime });

    await Promise.all(
      operations.map(async ({ alias, field, args }) => {
        const key = alias ?? field;
        const resolvedArgs: GraphQLVariables = { ...vars, ...args };
        try {
          switch (field) {
            case 'credential':
              data[key] = await resolvers.resolveCredential(resolvedArgs);
              break;
            case 'credentials':
              data[key] = await resolvers.resolveCredentials(resolvedArgs);
              break;
            case 'credentialsByIssuer':
              data[key] = await resolvers.resolveCredentialsByIssuer(resolvedArgs);
              break;
            case 'slice':
              data[key] = await resolvers.resolveSlice(resolvedArgs);
              break;
            case 'credentialCount':
              data[key] = await resolvers.resolveCredentialCount();
              break;
            case 'attestorReputation':
              data[key] = await resolvers.resolveAttestorReputation(resolvedArgs);
              break;
            case 'credentialTier':
              data[key] = await resolvers.resolveCredentialTier(resolvedArgs);
              break;
            case 'credentialRewards':
              data[key] = await resolvers.resolveCredentialRewards(resolvedArgs);
              break;
            case 'rewardsSummary':
              data[key] = await resolvers.resolveRewardsSummary(resolvedArgs);
              break;
            case 'searchCredentials':
              data[key] = await resolvers.resolveSearchCredentials(resolvedArgs);
              break;
            case 'tierStats':
              data[key] = await resolvers.resolveTierStats();
              break;
            case 'tierRequirements':
              data[key] = await resolveTierRequirements(resolvedArgs);
              break;
            case 'redemptionRequests':
              data[key] = await resolveRedemptionRequests(resolvedArgs);
              break;
            default:
              errors.push({ message: `Unknown field: ${field}`, path: key });
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push({ message: msg, path: key });
          data[key] = null;
        }
      }),
    );

    const response: Record<string, unknown> = { data };
    if (errors.length > 0) response['errors'] = errors;

    const metrics = resolvers.getBenchmarkMetrics();
    res.set('X-GraphQL-Duration-Ms', String(metrics.elapsedMs));
    res.json(response);
  });

  /**
   * POST /api/graphql/subscriptions
   * Registers a lightweight subscription descriptor in the shared store/pub-sub
   * layer so clients can pair with the WebSocket event stream across replicas
   * and process restarts.
   */
  router.post('/subscriptions', graphqlOperationValidation, async (req: Request, res: Response) => {
    const { query, variables } = req.body as { query?: unknown; variables?: unknown };
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'query must be a non-empty string' });
      return;
    }
    const parsedVariables = variables && typeof variables === 'object' && !Array.isArray(variables)
      ? variables as GraphQLVariables
      : {};
    const record = await subscriptionStore.create(query, parsedVariables);
    res.status(201).json({
      subscription: record,
      stream: '/ws',
    });
  });

  router.get('/subscriptions/:id', subscriptionIdValidation, async (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const record = await subscriptionStore.get(id);
    if (!record) {
      res.status(404).json({ error: 'subscription not found' });
      return;
    }
    res.json({ subscription: record, stream: '/ws' });
  });

  router.delete('/subscriptions/:id', subscriptionIdValidation, async (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const deleted = await subscriptionStore.delete(id);
    res.status(deleted ? 204 : 404).send(deleted ? undefined : { error: 'subscription not found' });
  });

  /**
   * GET /api/graphql
   * Returns schema information and federation metadata for discoverability.
   */
  router.get('/', (_req: Request, res: Response) => {
    res.json({
      endpoint: 'POST /api/graphql',
      description: 'GraphQL-compatible batch query endpoint',
      supported_fields: [
        'credential(id: ID)',
        'credentials(ids: [ID])',
        'slice(id: ID)',
        'credentialCount',
        'attestorReputation(address: String)',
        'credentialTier(id: ID)',
        'credentialRewards(id: ID)',
        'tierRequirements',
        'redemptionRequests(id: ID, limit: Int)',
      ],
      example: {
        query: '{ credential(id: "1") { id subject issuer } credentialTier(id: "1") { tier tier_points } tierRequirements { tier min_points } }',
      },
    });
  });

  return router;
}

import { simulateCall, u64Val, addressVal } from '../soroban.js';
export default createGraphqlRouter({
  simulateCall,
  u64Val: u64Val as any,
  addressVal: addressVal as any,
} as SorobanClient);
