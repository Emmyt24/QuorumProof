# `require_auth` audit: public contract functions (issues #2175, #2176, #2177)

This audit classifies public contract entry points that write storage and
records how each one authorises its caller. It covers the three contracts named
in the Stellar Wave audit issues:

- `contracts/quorum_proof/src/lib.rs` (#2175)
- `contracts/sbt_registry/src/lib.rs` (#2176)
- `contracts/zk_verifier/src/lib.rs` (#2177)

## Method

1. Parse each `#[contractimpl]` public function (test modules excluded) and
   flag those whose body writes persistent or instance storage
   (`storage().{persistent,instance}().set/remove`) without a direct
   `require_auth()` / `require_auth_for_args()` call.
2. Triage every flagged function by hand. Many flags are false positives:
   local `Vec::set`, `extend_ttl` on read paths, and cache writes derived only
   from on-chain data.
3. For each state-changing function that takes a caller, owner, subject or
   attestor address, confirm the address authorises the call.

## Classification: `quorum_proof` (#2175)

| Function | Class | Action |
| --- | --- | --- |
| `record_attestor_health` | Attestor self-report | **Fixed:** `attestor.require_auth()`. Previously anyone could record health for any attestor. |
| `record_attestor_position` | Attestor self-report | **Fixed:** `attestor.require_auth()`. Previously anyone could record a consensus position for any attestor. |
| `update_slice_quality_metrics` | Owner-managed | **Fixed:** the slice must exist and `slice.creator.require_auth()`. |
| `wrap_credential_for_transfer` | Owner-initiated | **Fixed:** `cred.subject.require_auth()`, because the subject is recorded as `wrapped_by`. |
| `rollback_attestation_request`, `check_and_rollback_attestation` | Permissionless by design | Unchanged. Documented as "anyone can trigger once the window has passed"; the expiry check is the gate. |
| `expire_proof_requests`, `get_proof_request` | Time-based housekeeping | Unchanged. Expiry depends only on ledger time. |
| `validate_contract_state` | Diagnostic | Unchanged. Writes a report derived from on-chain state. |
| `update_slice_performance_metrics`, `calculate_slice_performance_score` | Derived metrics | Unchanged. Computed only from on-chain slice state. |
| `recommend_attestors`, `check_quorum_intersection`, `warm_verification_cache`, `verify_threshold_attestation` | Derived caches | Unchanged. Results are recomputed or verified from inputs; the cache holds no caller-owned state. |
| `is_attested` | Read path that writes history | **Follow-up:** a read writes `SliceConsensusHistory`. Not an authorisation hole, but it should be split into a pure read and an explicit recorder. Not changed here. |
| `get_stake_liquidation_history` | Getter | No write. The earlier flag was a false positive caused by a merge splice that has since been repaired. |

The `quorum_proof` changes were made by code reading only. The crate does not
currently compile on `main` (see "Known build breakage" below), so the new
negative tests for these functions are a follow-up that depends on that repair.

## Classification: `sbt_registry` (#2176)

A direct-auth scan found no public function that writes storage without its own
`require_auth()`. Ownership and admin checks are performed in addition:

- Owner-gated: `burn`, `burn_sbt`, `update_metadata`, `set_co_owner`,
  `update_sbt_metadata_commitment`, `register_sbt_in_marketplace`,
  `transfer_ownership_dual` (uses the token owner, so it takes no caller).
- Admin-gated: `set_reputation_config`, `set_credential_cache_ttl`,
  `update_quorum_proof_id`, `add_holder_to_blacklist`,
  `remove_holder_from_blacklist`, `batch_transfer`, `update_admin`.
- `transfer` is always rejected by design (ADR-002, non-transferability).

Negative (unauthorised-caller) tests were added for `update_metadata`,
`set_co_owner`, `update_sbt_metadata_commitment`,
`register_sbt_in_marketplace` and `set_reputation_config`, with a positive
control for the owner. Existing tests already covered the burn, mint and
blacklist paths.

## Classification: `zk_verifier` (#2177)

- `submit_time_bound_proof` is the only flagged function and is permissionless
  by design. The timestamp is the ledger time of the first submission, and the
  caller cannot supply or backdate it, so it is not an authorisation gap.
- Verification-key, SRS, circuit-parameter and constraint-system registration
  (`set_verifying_key`, `rotate_verifying_key`, `set_plonk_verifying_key`,
  `rotate_plonk_verifying_key`, `set_groth16_verifying_key`,
  `rotate_groth16_verifying_key`, `set_plonk_srs`, `rotate_plonk_srs`,
  `set_circuit_parameters`, `register_constraint_system`,
  `set_schnorr_public_key`) already require `admin.require_auth()` and an
  admin equality check.
- Negative tests were added for each of the ten entry points that lacked one,
  in `tests_issue_2177`, with a positive control.

## Known build breakage on `main`

Recorded here because it blocks running the tests for the items above:

- `quorum_proof/src/lib.rs`: a merge splice (from the #1598–#1601 and
  #1590–#1593 feature merges) truncated `stake_credential`, left
  `get_stake_liquidation_history` without its closing brace, and inserted
  function bodies inside other functions. The block ordering was repaired.
- `quorum_proof/src/range_proofs.rs`: a test was truncated mid-assertion.
- `quorum_proof` production build still has about 60 compile errors (symbol and
  name length limits, `soroban_sdk::IntoVal`, `format!` under `no_std`,
  missing `DataKey` and `ContractError::NotFound`, and others). These are
  outside the scope of this audit.
- `zk_verifier/src/lib.rs`: two identical `#[contractimpl]` blocks defined the
  same functions. One copy was removed. `groth16_test_prover.rs` was missing
  `use ff::Field;`.
- `zk_verifier` and `sbt_registry` tests: several pre-existing failures in
  `verify_claim`, the proptests and the batch-transfer event test. These are
  unrelated to the auth changes and are not addressed here.
