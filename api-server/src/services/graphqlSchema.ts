export const graphqlSchema = `
type Query {
  credential(id: ID!): Credential
  credentials(ids: [ID!]!): [Credential]
  credentialsByIssuer(issuer: String!, limit: Int, offset: Int, cursor: String): CredentialConnection
  credentialsByHolder(holder: String!, limit: Int, offset: Int): CredentialConnection
  slice(id: ID!): Slice
  credentialCount: Int!
  attestorReputation(address: String!): AttestorReputation
  credentialTier(credentialId: ID!): CredentialTier
  credentialRewards(credentialId: ID!, status: String): [Reward]
  rewardsSummary(credentialId: ID!): RewardSummary
  searchCredentials(query: String!, limit: Int, offset: Int): CredentialSearchResults
  tierStats: [TierStatistic]!
}

type Mutation {
  updateCredentialReputation(credentialId: ID!, scoreIncrement: Int!): CredentialTier
  claimReward(credentialId: ID!, rewardId: ID!): RewardEscrow
  settleEscrow(escrowId: ID!, settlementHash: String!): RewardEscrow
}

type Credential {
  id: ID!
  type: String
  subject: String
  issuer: String
  holder: String
  issuanceDate: String
  expirationDate: String
  revoked: Boolean
  suspended: Boolean
  metadata: String
  version: Int
  tier: CredentialTier
  rewards: [Reward]
}

type CredentialConnection {
  edges: [CredentialEdge!]!
  pageInfo: PageInfo!
  totalCount: Int!
}

type CredentialEdge {
  node: Credential!
  cursor: String!
}

type PageInfo {
  hasNextPage: Boolean!
  hasPreviousPage: Boolean!
  startCursor: String
  endCursor: String
}

type Slice {
  id: ID!
  validators: [String!]!
  quorumThreshold: Int
  created: String
}

type AttestorReputation {
  address: String!
  score: Int!
}

type CredentialTier {
  credentialId: ID!
  tier: String!
  reputationScore: Int!
  createdAt: String!
  updatedAt: String!
  promotedAt: String
}

type Reward {
  id: ID!
  credentialId: ID!
  tier: String!
  amount: String!
  status: String!
  earnedAt: String!
  expiresAt: String!
  claimedAt: String
  createdAt: String!
}

type RewardEscrow {
  id: ID!
  credentialId: ID!
  rewardId: ID!
  amount: String!
  status: String!
  heldUntil: String!
  settledAt: String
  settlementHash: String
  createdAt: String!
}

type RewardSummary {
  total: String!
  claimed: String!
  pending: String!
}

type CredentialSearchResults {
  results: [Credential!]!
  totalCount: Int!
  hasMore: Boolean!
}

type TierStatistic {
  tier: String!
  count: Int!
  avgReputation: Int!
}
`;

export const federatedSchema = `
extend schema
  @link(url: "https://specs.apollo.dev/federation/v2.0")

type Credential @key(fields: "id") {
  id: ID! @external
  __typename: String!
}

type CredentialTier @key(fields: "credentialId") {
  credentialId: ID! @external
  __typename: String!
}

type AttestorReputation @key(fields: "address") {
  address: String! @external
  __typename: String!
}
`;

/**
 * Documented authorisation requirement for every root Mutation field (#2134).
 * The schema test fails if a mutation is added without an entry here, or if
 * an entry remains for a mutation that was removed.
 *
 * Mutations are not executed by /api/graphql today (see routes/graphql.ts);
 * any resolver added for one of these fields must enforce its requirement.
 */
export const GRAPHQL_MUTATION_AUTHORIZATION: Record<string, { requirement: 'authenticated'; description: string }> = {
  updateCredentialReputation: {
    requirement: 'authenticated',
    description: 'Requires an authenticated caller (requireAuth) before changing a credential reputation score.',
  },
  claimReward: {
    requirement: 'authenticated',
    description: 'Requires an authenticated caller (requireAuth); the claimant must hold the credential.',
  },
  settleEscrow: {
    requirement: 'authenticated',
    description: 'Requires an authenticated caller (requireAuth) to settle a reward escrow.',
  },
};

/**
 * Nesting depth of an operation: the maximum number of open `{` at any point.
 * Enforced by the router against GRAPHQL_MAX_DEPTH.
 */
export function maxGraphqlDepth(query: string): number {
  let depth = 0;
  let maxDepth = 0;
  for (const char of query) {
    if (char === '{') {
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
    } else if (char === '}') {
      depth = Math.max(0, depth - 1);
    }
  }
  return maxDepth;
}

/**
 * Approximate query complexity: the number of field names selected in the
 * operation body. String literals and argument lists are ignored, so
 * `credential(id: "1") { id }` has complexity 1 and `{ a b c }` has 3.
 * Enforced by the router against GRAPHQL_MAX_COMPLEXITY (#2134).
 */
export function graphqlComplexity(query: string): number {
  const start = query.indexOf('{');
  if (start === -1) return 0;
  const body = query
    .slice(start + 1)
    .replace(/"(?:[^"\\]|\\.)*"/g, '')
    .replace(/\([^)]*\)/g, '');
  return (body.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).length;
}

/** Root Mutation field names declared in `graphqlSchema`. */
export function listMutationFields(sdl: string = graphqlSchema): string[] {
  const match = sdl.match(/type Mutation \{([\s\S]*?)\n\}/);
  if (!match) return [];
  return Array.from(match[1].matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm), m => m[1]);
}
