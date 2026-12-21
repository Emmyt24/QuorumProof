# sbt_registry — Persistent TTL Coverage (Issue #2171)

This table records how every persistent key family in `contracts/sbt_registry/src/lib.rs`
is kept alive. A persistent entry is archived once its TTL lapses, so any key family that
is written without `extend_ttl` silently disappears after roughly 4,096 ledgers in the default
environment.

Constants (`lib.rs`):

- `STANDARD_TTL = 16_384` — threshold: extend when remaining TTL is at or below this.
- `EXTENDED_TTL = 524_288` — target: extend the entry's life to this many ledgers.

Every write to a persistent key is followed by `extend_ttl(key, STANDARD_TTL, EXTENDED_TTL)`.

## Sensitive families (covered by ledger-advance tests)

| Key family | Holds | Write sites | Extended | Ledger-advance test |
|---|---|---|---|---|
| `Token(u64)` | Ownership record | 12 | 12 / 12 | `tests_ttl_2171::test_ownership_records_survive_ledger_advance` |
| `Owner(u64)` | Current owner | 8 | 8 / 8 | `tests_ttl_2171::test_ownership_records_survive_ledger_advance` |
| `OwnerTokens(Address)` | Owner → token list | 16 | 16 / 16 | `tests_ttl_2171::test_ownership_records_survive_ledger_advance` |
| `RevocationReason(u64)` | Revocation record | 1 | 1 / 1 | `tests_ttl_2171::test_revocation_record_survives_ledger_advance` |
| `ClawbackRequest(u64)` | Clawback request | 2 | 2 / 2 | `tests_ttl_2171::test_clawback_records_survive_ledger_advance` |
| `PendingClawbackBySbt(u64)` | One-pending-clawback guard | 1 | 1 / 1 | `tests_ttl_2171::test_clawback_records_survive_ledger_advance` |
| `DataKey2::PendingClawbacks` | Pending clawback index | 2 set, 1 remove | 2 / 2 set | `tests_ttl_2171::test_clawback_records_survive_ledger_advance` |

`PendingClawbacks` is stored as `DataKey2::PendingClawbacks`. It is extended on both the insert
path and the remove-but-not-empty path (an empty index is removed outright, so there is nothing to keep alive).
The clawback test reads it back after the advance.

## Other persistent families

| Key family | Write sites | Extended | Notes |
|---|---|---|---|
| `Delegation(u64)` | 1 | 1 / 1 | |
| `CoOwnerProposal(u64)` | 1 | 1 / 1 | |
| `SbtMetadataUri(u64)` | 1 | 1 / 1 | |
| `SBTAppeal(u64)` | 1 | 1 / 1 | |
| `SBTProofOfPossession(u64)` | 1 | 1 / 1 | |
| `MetadataCommitment(u64)` | 1 | 1 / 1 | |
| `AttestorDelegation(u64)` | 2 | 2 / 2 | |
| `SbtAttributeKeys(u64)` | 2 | 2 / 2 | |
| `SbtMarketplaces(u64)` | 2 | 2 / 2 | |
| `MarketplaceIndex(Bytes)` | 2 | 2 / 2 | Extension added for the first write in #2171 |
| `GlobalMarketplaceRegistry` | 1 | 1 / 1 | |
| `CommitmentNonce(u64)` | 1 | 1 / 1 | |
| `CompressedMetadata(u64)` | 3 | 3 / 3 | |
| `CredentialCache(u64)` | 2 | 2 / 2 | Cache entry; also validated against its own `cached_at` expiry |

## Method

Coverage was checked by scanning every `persistent().set(...)` site and confirming that an
`extend_ttl` on the same key follows it. The scan does not follow multi-line calls, so each
row whose count looks low was checked by hand before this table was written.
