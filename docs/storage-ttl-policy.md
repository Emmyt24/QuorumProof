# Persistent Storage TTL Policy

Issues #2167, #2168, #2169, #2170.

A persistent entry is archived when its TTL runs out. An archived entry cannot be
read until it is restored, so a record that must outlive the default TTL needs an
explicit `extend_ttl` call. This document records the policy used by each contract
module and the persistent key families it covers.

## Policy

- Thresholds: `STANDARD_TTL = 16_384` ledgers (about 22 hours) and
  `EXTENDED_TTL = 524_288` ledgers (about 30 days), as defined in
  `contracts/quorum_proof/src/lib.rs`. `extend_ttl(key, STANDARD_TTL, EXTENDED_TTL)`
  extends the entry when less than `STANDARD_TTL` ledgers remain.
- Every write to a persistent key is followed by `extend_ttl`.
- Every read of a persistent key that exists is followed by `extend_ttl`, so a
  record that is in use stays alive.
- A missing key is not extended. Its absence is the answer.
- The contract instance is extended in the same way. Instance storage holds the
  admin and registry flags, so a contract whose instance is archived is unusable
  even when every persistent key is extended.

## `quorum_proof`: migration records (#2167)

`contracts/quorum_proof/src/migration_v2.rs`. All keys are persistent.

| Key | Written by | Read by |
|---|---|---|
| `DataKeyMigrationV2::SchemaVersion` | `init_migration_v2`, `start_migration_v1_to_v2`, `migrate_chunk_v1_to_v2`, `set_schema_version` | `get_schema_version` |
| `DataKeyMigrationV2::MigrationCheckpoint` | `start_migration_v1_to_v2`, `migrate_chunk_v1_to_v2`, `pause_migration`, `resume_migration`, `rollback_migration` | `migrate_chunk_v1_to_v2`, `get_migration_status`, `validate_migration_integrity` |
| `DataKeyMigrationV2::ValidationErrors(job_id)` | `migrate_chunk_v1_to_v2` (appended per chunk) | not read by the contract |
| `DataKeyMigrationV2::CredentialVersionTag(id)` | `transform_credential_v1_to_v2` | `get_credential_version_tag`, `transform_credential_v1_to_v2` (idempotency check) |

The migration job itself (`DataKeyMigration::Job`) is stored in instance storage by
`migration.rs` and is already extended there.

Migration records use the policy above. A record written by a migration is kept for
`EXTENDED_TTL` ledgers after its last write or read. A chunk that is replayed after
a crash reads the same tags, so the idempotency marker is still present.

## `quorum_proof`: version records (#2168)

`contracts/quorum_proof/src/version.rs`. All keys are persistent `Symbol`s.

| Key | Written by | Read by |
|---|---|---|
| `contract_version` | `set_contract_version` | `get_contract_version` |
| `version_history` | `add_version_to_history` | `get_version_history`, `add_version_to_history` |
| `upgrade_compatibility` | `register_compatibility` | `check_upgrade_compatibility` |

Without an extension, `get_contract_version` falls back to `Version::current()`
once the record expires. A version check would then pass on a stale default instead
of failing. Every write, and every read of an existing record, extends the entry.

## `quorum_proof`: state validation records (#2169)

`contracts/quorum_proof/src/state_validation.rs`. All keys are persistent `Symbol`s.

| Key | Written by | Read by |
|---|---|---|
| `state_validation_log` | `log_validation` | `get_validation_history`, `log_validation` |
| `state_checkpoint` | `store_checkpoint` | `get_last_checkpoint`, `detect_corruption` (via `get_last_checkpoint`) |
| `state_alerts` | `alert_on_inconsistency` | `get_state_alerts`, `alert_on_inconsistency` |

The alert log is a bounded ring buffer (`MAX_STATE_ALERTS`). An alert that expires
disappears silently, and the event emitted by `alert_on_inconsistency` is not a
substitute for the stored log. The extension keeps the log readable for as long as
it is written or read.

## `zk_verifier`: proof-hash registry (#2170)

`contracts/zk_verifier/src/lib.rs`. The registry is the only persistent storage in
this contract. The other `extend_ttl` calls in the file target instance storage.

| Key | Written by | Read by |
|---|---|---|
| `DataKey::ProofHashCount` | `register_proof_hash` | `register_proof_hash`, `get_proof_hash_count`, `get_proof_hash_registry` |
| `DataKey::ProofHashAt(index)` | `register_proof_hash` | `get_proof_hash_registry` |

Before this change, `get_proof_hash_count` and `get_proof_hash_registry` read these
keys without extending them. The registry also depends on instance storage
(`Admin`, `Registrar(..)`, `ProofRevocationStatus(..)`). `initialize` and
`register_proof_hash` now extend the instance as well.

Regression tests: `tests_issue_2170` in `contracts/zk_verifier/src/lib.rs`. Each
test registers hashes, advances the ledger past the default persistent TTL, and reads
the key family back. Both tests fail when the `extend_ttl` call in
`extend_registry_key` is removed.

## Test pattern

Tests advance the ledger by `min_persistent_entry_ttl + 1` (read from
`env.ledger().get()`), so the test does not depend on a hard-coded default:

```rust
let default_ttl = env.ledger().get().min_persistent_entry_ttl;
env.ledger().with_mut(|li| li.sequence_number += default_ttl + 1);
```

A record that was not extended is archived at that point. The test then reads the
record and fails if it is missing.
