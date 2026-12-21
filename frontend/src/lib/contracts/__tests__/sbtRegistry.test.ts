// @vitest-environment node
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

const rpc = vi.hoisted(() => ({
  simulateTransaction: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  class MockServer {
    simulateTransaction = rpc.simulateTransaction;
  }
  return {
    ...actual,
    rpc: { ...actual.rpc, Server: MockServer },
  };
});

import {
  Address,
  Keypair,
  StrKey,
  scValToNative,
  nativeToScVal,
  Networks,
  xdr,
} from '@stellar/stellar-sdk';

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const OWNER = Keypair.random().publicKey();
const DELEGATEE = Keypair.random().publicKey();

type Invocation = {
  contractId: string;
  functionName: string;
  args: unknown[];
  networkPassphrase: string;
};

/** Decode the transaction the client sent to simulateTransaction. */
function lastInvocation(): Invocation {
  const tx = rpc.simulateTransaction.mock.calls.at(-1)?.[0];
  if (!tx) throw new Error('simulateTransaction was not called');
  const invoke = tx.operations[0].func.invokeContract();
  return {
    contractId: StrKey.encodeContract(invoke.contractAddress().contractId()),
    functionName: invoke.functionName().toString(),
    args: invoke.args().map((arg: xdr.ScVal) => scValToNative(arg)),
    networkPassphrase: tx.networkPassphrase,
  };
}

function okResult(retval: xdr.ScVal) {
  return { result: { retval } };
}

type Client = typeof import('../sbtRegistry');
let client: Client;

async function loadClient(): Promise<Client> {
  vi.resetModules();
  return (await import('../sbtRegistry')) as Client;
}

beforeAll(() => {
  vi.stubEnv('VITE_STELLAR_RPC_URL', 'https://rpc.test.invalid');
  vi.stubEnv('VITE_STELLAR_NETWORK', 'testnet');
  vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', CONTRACT_ID);
});

beforeEach(async () => {
  vi.clearAllMocks();
  client = await loadClient();
});

describe('sbtRegistry contract client', () => {
  describe('argument encoding', () => {
    it('mintSbt sends owner address, u64 credential id and bytes metadata', async () => {
      const metadata = new Uint8Array([1, 2, 3]);
      rpc.simulateTransaction.mockResolvedValue(okResult(nativeToScVal(42n, { type: 'u64' })));

      await client.mintSbt(OWNER, 7, metadata);

      const call = lastInvocation();
      expect(call.functionName).toBe('mint');
      expect(call.args[0]).toBe(OWNER);
      expect(call.args[1]).toBe(7n);
      expect(Buffer.from(call.args[2] as Uint8Array)).toEqual(Buffer.from(metadata));
    });

    it('mintSbt accepts bigint credential ids and encodes them identically', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(nativeToScVal(1n, { type: 'u64' })));

      await client.mintSbt(OWNER, 7n, new Uint8Array());
      expect(lastInvocation().args[1]).toBe(7n);
    });

    it('getToken sends a u64 token id', async () => {
      rpc.simulateTransaction.mockResolvedValue(
        okResult(nativeToScVal({ id: 1n, owner: OWNER, credential_id: 2n, metadata_uri: new Uint8Array() }, { type: 'map' })),
      );
      await client.getToken(5);
      expect(lastInvocation()).toMatchObject({ functionName: 'get_token', args: [5n] });
    });

    it('ownerOf sends a u64 token id', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(new Address(OWNER).toScVal()));
      await expect(client.ownerOf(9)).resolves.toBe(OWNER);
      expect(lastInvocation()).toMatchObject({ functionName: 'owner_of', args: [9n] });
    });

    it('getTokensByOwner sends the owner address', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(nativeToScVal([1n, 2n], { type: 'u64' })));
      await expect(client.getTokensByOwner(OWNER)).resolves.toEqual([1n, 2n]);
      expect(lastInvocation()).toMatchObject({ functionName: 'get_tokens_by_owner', args: [OWNER] });
    });

    it('delegateSbtRights sends owner, token id, delegatee and expiry', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvVoid()));

      await client.delegateSbtRights(OWNER, 3, DELEGATEE, 1700000000);

      expect(lastInvocation()).toMatchObject({
        functionName: 'delegate_sbt_rights',
        args: [OWNER, 3n, DELEGATEE, 1700000000n],
      });
    });

    it('getDelegation sends a u64 token id', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvVoid()));
      await client.getDelegation(4);
      expect(lastInvocation()).toMatchObject({ functionName: 'get_delegation', args: [4n] });
    });

    it('isDelegateActive sends token id then delegatee address', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvBool(true)));

      await expect(client.isDelegateActive(4, DELEGATEE)).resolves.toBe(true);
      expect(lastInvocation()).toMatchObject({
        functionName: 'is_delegate_active',
        args: [4n, DELEGATEE],
      });
    });
  });

  describe('contract configuration', () => {
    it('targets the contract ID from VITE_CONTRACT_SBT_REGISTRY', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvBool(false)));
      await client.isDelegateActive(1, DELEGATEE);
      expect(lastInvocation().contractId).toBe(CONTRACT_ID);
    });

    it('uses a different contract ID when configuration changes', async () => {
      const otherId = StrKey.encodeContract(Buffer.alloc(32, 4));
      vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', otherId);
      client = await loadClient();

      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvBool(false)));
      await client.isDelegateActive(1, DELEGATEE);
      expect(lastInvocation().contractId).toBe(otherId);

      vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', CONTRACT_ID);
    });

    it('throws when VITE_CONTRACT_SBT_REGISTRY is not set', async () => {
      vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', '');
      client = await loadClient();

      await expect(client.getToken(1)).rejects.toThrow('VITE_CONTRACT_SBT_REGISTRY is not set');
      expect(rpc.simulateTransaction).not.toHaveBeenCalled();
      vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', CONTRACT_ID);
    });

    it('builds transactions for the configured network passphrase', async () => {
      rpc.simulateTransaction.mockResolvedValue(okResult(xdr.ScVal.scvBool(false)));
      await client.isDelegateActive(1, DELEGATEE);
      expect(lastInvocation().networkPassphrase).toBe(Networks.TESTNET);
    });
  });

  describe('simulation error mapping', () => {
    it('maps a simulation error to an Error carrying the RPC message', async () => {
      rpc.simulateTransaction.mockResolvedValue({ error: 'HostError: token not found' });

      await expect(client.getToken(99)).rejects.toThrow('HostError: token not found');
    });

    it('falls back to a generic message when the simulation error has no text', async () => {
      rpc.simulateTransaction.mockResolvedValue({ error: '' });

      await expect(client.getToken(99)).rejects.toThrow('Simulation failed');
    });

    it('throws when simulation succeeds without a return value', async () => {
      rpc.simulateTransaction.mockResolvedValue({});

      await expect(client.ownerOf(1)).rejects.toThrow('No result returned from simulation');
    });
  });
});
