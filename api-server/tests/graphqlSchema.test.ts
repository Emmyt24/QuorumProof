import { describe, it, expect } from 'vitest';
import {
  graphqlSchema,
  federatedSchema,
  GRAPHQL_MUTATION_AUTHORIZATION,
  listMutationFields,
  maxGraphqlDepth,
  graphqlComplexity,
} from '../src/services/graphqlSchema.js';

/**
 * Issue #2134 — regression tests for the GraphQL schema definition: the SDL
 * must not change unintentionally, every mutation must document its
 * authorisation requirement, and the depth and complexity limits the router
 * enforces must count correctly.
 *
 * The router (routes/graphql.ts) is not imported here: it pulls in the
 * Soroban client, which is not needed to test the schema itself.
 */

describe('GraphQL schema (#2134)', () => {
  describe('SDL snapshot', () => {
    it('matches the committed snapshot of the public and federated SDL', async () => {
      const sdl = `${graphqlSchema}\n# --- federated ---\n${federatedSchema}`;
      // Fails on any unintended change. To accept an intended change, run
      // `npx vitest --run -u tests/graphqlSchema.test.ts` and commit the diff.
      await expect(sdl).toMatchFileSnapshot('./__snapshots__/graphql-schema.sdl');
    });

    it('still declares the query fields the router documents', () => {
      for (const field of ['credential', 'credentials', 'credentialsByIssuer', 'slice', 'credentialCount', 'tierStats']) {
        expect(graphqlSchema).toMatch(new RegExp(`^\\s*${field}\\s*[(:]`, 'm'));
      }
    });
  });

  describe('mutation authorisation', () => {
    const mutations = listMutationFields();

    it('finds the root Mutation fields in the schema', () => {
      expect([...mutations].sort()).toEqual(['claimReward', 'settleEscrow', 'updateCredentialReputation']);
    });

    it('documents an authorisation requirement for every mutation', () => {
      for (const name of mutations) {
        const entry = GRAPHQL_MUTATION_AUTHORIZATION[name];
        expect(entry, `missing authorisation doc for mutation ${name}`).toBeDefined();
        expect(entry.requirement).toBe('authenticated');
        expect(entry.description.trim().length).toBeGreaterThan(0);
      }
    });

    it('has no authorisation entry for a mutation that no longer exists', () => {
      expect(Object.keys(GRAPHQL_MUTATION_AUTHORIZATION).sort()).toEqual([...mutations].sort());
    });
  });

  describe('depth limit', () => {
    it('measures the deepest nesting of selection sets', () => {
      expect(maxGraphqlDepth('{ a }')).toBe(1);
      expect(maxGraphqlDepth('{ a { b { c } } }')).toBe(3);
      expect(maxGraphqlDepth('{ a { b } } { c { d } }')).toBe(2);
    });

    it('flags a query one level deeper than a limit of 3', () => {
      const query = '{ credential(id: "1") { tier { rewards { id { x } } } } }';
      expect(maxGraphqlDepth(query)).toBe(5);
      expect(maxGraphqlDepth(query) > 3).toBe(true);
    });

    it('accepts a query exactly at the default limit of 8', () => {
      const query = `{ ${'a { '.repeat(7)}b${' }'.repeat(7)} }`;
      expect(maxGraphqlDepth(query)).toBe(8);
      expect(maxGraphqlDepth(query) > 8).toBe(false);
    });
  });

  describe('complexity limit', () => {
    it('counts selected field names', () => {
      expect(graphqlComplexity('{ a b c }')).toBe(3);
      expect(graphqlComplexity('{ credentialCount tierStats slice credential credentials }')).toBe(5);
      expect(graphqlComplexity('query Q { x }')).toBe(1);
    });

    it('ignores string literals and argument lists', () => {
      expect(graphqlComplexity('{ credential(id: "a b c d") { id } }')).toBe(2);
    });

    it('returns 0 for input with no selection set', () => {
      expect(graphqlComplexity('no braces')).toBe(0);
    });

    it('a 101-field query is over the default limit of 100', () => {
      const fields = Array.from({ length: 101 }, (_, i) => `f${i}`).join(' ');
      expect(graphqlComplexity(`{ ${fields} }`) > 100).toBe(true);
    });
  });
});
