import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Address, StrKey, scValToNative, xdr } from '@stellar/stellar-sdk'
import { renderHook } from '@testing-library/react'

/**
 * Unit tests for the dashboard contract clients (#2165):
 * quorumProof.ts, sbtRegistry.ts, zkVerifier.ts and useContractClient.ts.
 *
 * Contract IDs are read from Vite env vars at module load, so each test
 * configures the env and re-imports the modules. `fetch` is stubbed, and the
 * request body is decoded back to XDR so argument encoding is checked against
 * the real invocation.
 */

const RPC_URL = 'https://rpc.test.invalid'
// Fixed, valid strkeys (checksummed) so the tests need no Buffer polyfill.
const QP_ID = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526'
const SBT_ID = 'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ'
const ZK_ID = 'CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3'
const ACCOUNT = 'GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S'

type Clients = {
  quorumProof: typeof import('./quorumProof')
  sbtRegistry: typeof import('./sbtRegistry')
  zkVerifier: typeof import('./zkVerifier')
  rpc: typeof import('./rpc')
  useContractClient: typeof import('./useContractClient')
}

let clients: Clients
let fetchMock: ReturnType<typeof vi.fn>

/** Load fresh client modules with the given contract IDs configured. */
async function loadClients(ids: { qp?: string; sbt?: string; zk?: string } = {}): Promise<Clients> {
  vi.stubEnv('VITE_STELLAR_RPC_URL', RPC_URL)
  vi.stubEnv('VITE_STELLAR_NETWORK', 'testnet')
  vi.stubEnv('VITE_CONTRACT_QUORUM_PROOF', ids.qp ?? QP_ID)
  vi.stubEnv('VITE_CONTRACT_SBT_REGISTRY', ids.sbt ?? SBT_ID)
  vi.stubEnv('VITE_CONTRACT_ZK_VERIFIER', ids.zk ?? ZK_ID)
  vi.resetModules()
  return {
    quorumProof: await import('./quorumProof'),
    sbtRegistry: await import('./sbtRegistry'),
    zkVerifier: await import('./zkVerifier'),
    rpc: await import('./rpc'),
    useContractClient: await import('./useContractClient'),
  }
}

/** Decode the simulateTransaction request body into the invoked contract call. */
function decodeLastInvocation() {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  if (!call) throw new Error('fetch was not called')
  const request = JSON.parse(call[1].body)
  const envelope = xdr.TransactionEnvelope.fromXDR(request.params.transaction, 'base64')
  const operation = envelope.v1().tx().operations()[0]
  const invoke = operation.body().invokeHostFunctionOp().hostFunction().invokeContract()
  return {
    method: request.method,
    contractId: Address.fromScAddress(invoke.contractAddress()).toString(),
    functionName: invoke.functionName().toString(),
    args: invoke.args().map((arg) => scValToNative(arg)),
    sourceAccount: StrKey.encodeEd25519PublicKey(
      envelope.v1().tx().sourceAccount().ed25519(),
    ),
  }
}

/** Make the next RPC call return the given JSON-RPC result. */
function respondWith(result: unknown) {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: '2.0', id: 1, result }),
  })
}

beforeAll(async () => {
  clients = await loadClients()
})

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('quorumProof client (#2165)', () => {
  it('encodes issueCredential arguments and targets the quorum_proof contract', async () => {
    respondWith(42n)

    const id = await clients.quorumProof.issueCredential(ACCOUNT, 3, 'hash-abc', 1000n)

    const call = decodeLastInvocation()
    expect(call.method).toBe('simulateTransaction')
    expect(call.contractId).toBe(QP_ID)
    expect(call.functionName).toBe('issue_credential')
    // Numbers are encoded as 64-bit (scvU64). NOTE: the contract's issue_credential
    // takes (issuer, subject, credential_type: u32, ...), so this client's argument
    // list does not match the on-chain signature. Tracked separately.
    expect(call.args).toEqual([ACCOUNT, 3n, 'hash-abc', 1000n])
    expect(id).toBe(42n)
  })

  it('sends null for an omitted expiry', async () => {
    respondWith(1n)

    await clients.quorumProof.issueCredential(ACCOUNT, 1, 'hash')

    expect(decodeLastInvocation().args).toEqual([ACCOUNT, 1n, 'hash', null])
  })

  it('encodes getCredential with the credential ID and returns the decoded result', async () => {
    const credential = {
      id: 7n,
      subject: ACCOUNT,
      issuer: ACCOUNT,
      credential_type: 1,
      metadata_hash: 'hash',
      revoked: false,
      suspended: false,
      expires_at: null,
    }
    respondWith(credential)

    const result = await clients.quorumProof.getCredential(7n)

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('get_credential')
    expect(call.args).toEqual([7n])
    expect(result).toEqual(credential)
  })

  it('returns null when the credential does not exist', async () => {
    respondWith(null)

    await expect(clients.quorumProof.getCredential(99n)).resolves.toBeNull()
  })

  it('uses the caller as transaction source for revokeCredential', async () => {
    respondWith(undefined)

    await clients.quorumProof.revokeCredential(ACCOUNT, 5n)

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('revoke_credential')
    expect(call.args).toEqual([ACCOUNT, 5n])
    expect(call.sourceAccount).toBe(ACCOUNT)
  })

  it('propagates simulation errors from the contract', async () => {
    respondWith({ error: 'HostError: Error(Contract, #1)' })

    await expect(clients.quorumProof.getCredential(1n)).rejects.toThrow(
      'Soroban simulation error: HostError: Error(Contract, #1)',
    )
  })
})

describe('sbtRegistry client (#2165)', () => {
  it('encodes mint arguments and uses the owner as source', async () => {
    respondWith(3n)

    const tokenId = await clients.sbtRegistry.mint(ACCOUNT, 12n, 'ipfs://meta')

    const call = decodeLastInvocation()
    expect(call.contractId).toBe(SBT_ID)
    expect(call.functionName).toBe('mint')
    expect(call.args).toEqual([ACCOUNT, 12n, 'ipfs://meta'])
    expect(call.sourceAccount).toBe(ACCOUNT)
    expect(tokenId).toBe(3n)
  })

  it('returns the decoded token from getToken', async () => {
    const token = { id: 3n, owner: ACCOUNT, credential_id: 12n, metadata_uri: 'ipfs://meta' }
    respondWith(token)

    await expect(clients.sbtRegistry.getToken(3n)).resolves.toEqual(token)
    expect(decodeLastInvocation().functionName).toBe('get_token')
  })

  it('returns the owner address from ownerOf and null for an unknown token', async () => {
    respondWith(ACCOUNT)
    await expect(clients.sbtRegistry.ownerOf(3n)).resolves.toBe(ACCOUNT)
    expect(decodeLastInvocation().functionName).toBe('owner_of')

    respondWith(null)
    await expect(clients.sbtRegistry.ownerOf(404n)).resolves.toBeNull()
  })

  it('returns the list of token IDs from getTokensByOwner', async () => {
    respondWith([1n, 2n])

    await expect(clients.sbtRegistry.getTokensByOwner(ACCOUNT)).resolves.toEqual([1n, 2n])

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('get_tokens_by_owner')
    expect(call.args).toEqual([ACCOUNT])
  })

  it('encodes delegateSbtRights arguments and uses the owner as source', async () => {
    respondWith(undefined)

    await clients.sbtRegistry.delegateSbtRights(ACCOUNT, 3n, ACCOUNT, 5000n)

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('delegate_sbt_rights')
    expect(call.args).toEqual([ACCOUNT, 3n, ACCOUNT, 5000n])
    expect(call.sourceAccount).toBe(ACCOUNT)
  })

  it('checks delegate activity with the token ID and delegatee', async () => {
    respondWith(true)

    await expect(clients.sbtRegistry.isDelegateActive(3n, ACCOUNT)).resolves.toBe(true)

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('is_delegate_active')
    expect(call.args).toEqual([3n, ACCOUNT])
  })

  it('propagates RPC HTTP failures', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Unavailable' })

    await expect(clients.sbtRegistry.getDelegation(3n)).rejects.toThrow(
      'RPC HTTP error 503: Unavailable',
    )
  })
})

describe('zkVerifier client (#2165)', () => {
  it('encodes generateProofRequest arguments', async () => {
    const request = {
      id: 1n,
      credential_id: 4n,
      verifier: ACCOUNT,
      requested_at: 100n,
      claim_types: ['HasDegree'],
    }
    respondWith(request)

    const result = await clients.zkVerifier.generateProofRequest(4n, clients.zkVerifier.ClaimType.HasDegree)

    const call = decodeLastInvocation()
    expect(call.contractId).toBe(ZK_ID)
    expect(call.functionName).toBe('generate_proof_request')
    expect(call.args).toEqual([4n, ['HasDegree']])
    expect(result).toEqual(request)
  })

  it('encodes verifyClaim with the admin as source and the proof bytes as a list', async () => {
    respondWith(true)

    const proof = new Uint8Array([1, 2, 3])
    const valid = await clients.zkVerifier.verifyClaim(
      ACCOUNT,
      4n,
      clients.zkVerifier.ClaimType.HasLicense,
      proof,
    )

    const call = decodeLastInvocation()
    expect(call.functionName).toBe('verify_claim')
    expect(call.args).toEqual([ACCOUNT, 4n, ['HasLicense'], [1n, 2n, 3n]])
    expect(call.sourceAccount).toBe(ACCOUNT)
    expect(valid).toBe(true)
  })

  it('propagates simulation errors from verifyClaim', async () => {
    respondWith({ error: 'claim rejected' })

    await expect(
      clients.zkVerifier.verifyClaim(ACCOUNT, 4n, clients.zkVerifier.ClaimType.HasDegree, new Uint8Array([1])),
    ).rejects.toThrow('Soroban simulation error: claim rejected')
  })
})

describe('contract ID validation (#2165)', () => {
  it('rejects an account (G...) address configured as a contract ID', async () => {
    const mismatched = await loadClients({ qp: ACCOUNT })

    await expect(mismatched.quorumProof.getCredential(1n)).rejects.toThrow(
      /Invalid contract ID .*expected a Soroban contract address/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an empty contract ID without sending a request', async () => {
    const unset = await loadClients({ sbt: '' })

    await expect(unset.sbtRegistry.getToken(1n)).rejects.toThrow(/Invalid contract ID/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a malformed contract ID for the zk verifier', async () => {
    const bad = await loadClients({ zk: 'CNOTVALID' })

    await expect(bad.zkVerifier.generateProofRequest(1n, bad.zkVerifier.ClaimType.HasDegree)).rejects.toThrow(
      /Invalid contract ID "CNOTVALID"/,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts a well-formed contract ID', () => {
    expect(() => clients.rpc.assertValidContractId(QP_ID)).not.toThrow()
  })
})

describe('useContractClient (#2165)', () => {
  it('exposes all three contract clients', () => {
    const { result } = renderHook(() => clients.useContractClient.useContractClient())

    expect(result.current.quorumProof.getCredential).toBe(clients.quorumProof.getCredential)
    expect(result.current.sbtRegistry.mint).toBe(clients.sbtRegistry.mint)
    expect(result.current.zkVerifier.verifyClaim).toBe(clients.zkVerifier.verifyClaim)
  })

  it('returns a stable object reference across re-renders', () => {
    const { result, rerender } = renderHook(() => clients.useContractClient.useContractClient())
    const first = result.current

    rerender()

    expect(result.current).toBe(first)
  })
})
