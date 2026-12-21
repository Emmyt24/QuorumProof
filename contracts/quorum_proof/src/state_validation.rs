use soroban_sdk::{contracttype, Bytes, Env, String, Symbol, Vec};

use crate::ContractError;
use crate::{EXTENDED_TTL, STANDARD_TTL};

/// State validation result
#[contracttype]
#[derive(Clone, Debug)]
pub struct ValidationResult {
    pub is_valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub checked_at: u64,
}

/// State consistency check
#[contracttype]
#[derive(Clone, Debug)]
pub struct StateCheckpoint {
    pub timestamp: u64,
    pub credential_count: u64,
    pub slice_count: u64,
    pub attestation_count: u64,
    pub hash: Bytes,
}

/// Issue #1947: bounded ring buffer of state-consistency alerts.
///
/// The alert log is stored as a fixed-capacity ring buffer rather than an
/// unbounded `Vec<String>`. `buffer` holds at most [`MAX_STATE_ALERTS`]
/// entries; once full, new alerts overwrite the oldest entry and `head` is
/// advanced. `count` tracks how many entries are live (it stops growing once
/// it reaches the cap). `get_state_alerts` reconstructs the chronological
/// (oldest-first) view, so the on-chain list is always bounded while a contract
/// event is emitted for every alert so off-chain monitoring is notified
/// immediately.
#[contracttype]
#[derive(Clone, Debug)]
pub struct StateAlertLog {
    pub buffer: Vec<String>,
    pub head: u32,
    pub count: u32,
}

/// Maximum number of alerts retained on-chain by the ring buffer.
pub const MAX_STATE_ALERTS: u32 = 50;

const STATE_VALIDATION_LOG_KEY: &str = "state_validation_log";
const STATE_CHECKPOINT_KEY: &str = "state_checkpoint";
const STATE_ALERTS_KEY: &str = "state_alerts";

/// Issue #2169: extend the TTL of a persistent validation record.
///
/// Called on every write, and on every read of a record that exists. The
/// validation log, checkpoint and alert log are otherwise dropped at the default
/// persistent TTL, and the alert log would be lost without any error.
fn extend_validation_ttl(env: &Env, key: &Symbol) {
    env.storage()
        .persistent()
        .extend_ttl(key, STANDARD_TTL, EXTENDED_TTL);
}

/// Validate contract state consistency
pub fn validate_state(env: &Env) -> ValidationResult {
    let mut errors = Vec::new(env);
    let mut warnings = Vec::new(env);

    // Check 1: Verify admin is set
    if !env.storage().instance().has(&Symbol::new(env, "admin")) {
        errors.push_back(String::from_str(env, "Admin not initialized"));
    }

    // Check 2: Verify state version is valid
    let state_version: u32 = env.storage()
        .instance()
        .get(&Symbol::new(env, "state_version"))
        .unwrap_or(0);
    if state_version > 100 {
        warnings.push_back(String::from_str(env, "State version unusually high"));
    }

    // Check 3: Verify no negative counts
    let credential_count: u64 = env.storage()
        .persistent()
        .get(&Symbol::new(env, "credential_count"))
        .unwrap_or(0);
    if credential_count > 1_000_000_000 {
        warnings.push_back(String::from_str(env, "Credential count suspiciously high"));
    }

    let is_valid = errors.len() == 0;

    ValidationResult {
        is_valid,
        errors,
        warnings,
        checked_at: env.ledger().timestamp(),
    }
}

/// Create a checkpoint of current state for later comparison
pub fn create_checkpoint(env: &Env, credential_count: u64, slice_count: u64, attestation_count: u64) -> StateCheckpoint {
    let hash = compute_state_hash(env, credential_count, slice_count, attestation_count);

    StateCheckpoint {
        timestamp: env.ledger().timestamp(),
        credential_count,
        slice_count,
        attestation_count,
        hash,
    }
}

/// Store validation result in history
///
/// Returns `ContractError::InvalidInput` if the existing history is
/// inconsistent (an index inside the retained window cannot be read) instead
/// of aborting the invocation.
pub fn log_validation(env: &Env, result: &ValidationResult) -> Result<(), ContractError> {
    let key = Symbol::new(env, STATE_VALIDATION_LOG_KEY);
    let mut log: Vec<ValidationResult> = env.storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));

    log.push_back(result.clone());

    // Keep only last 100 validations to avoid storage bloat
    if log.len() > 100 {
        let mut trimmed = Vec::new(env);
        for i in (log.len() - 100)..log.len() {
            let entry = log.get(i).ok_or(ContractError::InvalidInput)?;
            trimmed.push_back(entry);
        }
        env.storage().persistent().set(&key, &trimmed);
    } else {
        env.storage().persistent().set(&key, &log);
    }
    extend_validation_ttl(env, &key);
    Ok(())
}

/// Get validation history
pub fn get_validation_history(env: &Env) -> Vec<ValidationResult> {
    let key = Symbol::new(env, STATE_VALIDATION_LOG_KEY);
    match env.storage().persistent().get::<Symbol, Vec<ValidationResult>>(&key) {
        Some(history) => {
            extend_validation_ttl(env, &key);
            history
        }
        None => Vec::new(env),
    }
}

/// Store state checkpoint
pub fn store_checkpoint(env: &Env, checkpoint: &StateCheckpoint) {
    let key = Symbol::new(env, STATE_CHECKPOINT_KEY);
    env.storage().persistent().set(&key, checkpoint);
    extend_validation_ttl(env, &key);
}

/// Get last checkpoint
pub fn get_last_checkpoint(env: &Env) -> Option<StateCheckpoint> {
    let key = Symbol::new(env, STATE_CHECKPOINT_KEY);
    let checkpoint: Option<StateCheckpoint> = env.storage().persistent().get(&key);
    if checkpoint.is_some() {
        extend_validation_ttl(env, &key);
    }
    checkpoint
}

/// Detect state corruption by comparing with checkpoint
pub fn detect_corruption(env: &Env, current_credential_count: u64, current_slice_count: u64, current_attestation_count: u64) -> bool {
    if let Some(checkpoint) = get_last_checkpoint(env) {
        // Check for impossible state transitions
        if current_credential_count < checkpoint.credential_count {
            return true; // Credentials can't decrease
        }
        if current_slice_count < checkpoint.slice_count {
            return true; // Slices can't decrease
        }
        if current_attestation_count < checkpoint.attestation_count {
            return true; // Attestations can't decrease
        }

        // Check for unrealistic jumps (more than 10x increase in single block)
        if current_credential_count > checkpoint.credential_count * 10 {
            return true;
        }
        if current_slice_count > checkpoint.slice_count * 10 {
            return true;
        }
        if current_attestation_count > checkpoint.attestation_count * 10 {
            return true;
        }
    }

    false
}

/// Compute a simple hash of state for integrity checking
fn compute_state_hash(env: &Env, credential_count: u64, slice_count: u64, attestation_count: u64) -> Bytes {
    // Simple, deterministic digest of the state counters so checkpoints can be
    // compared for tamper detection. This is intentionally not a cryptographic
    // hash; it only needs to change when any counter changes.
    let arr: [u8; 3] = [
        credential_count as u8,
        slice_count as u8,
        attestation_count as u8,
    ];
    Bytes::from_slice(env, &arr)
}

/// Issue #1947: record a state-consistency alert in a bounded ring buffer and
/// emit a contract event.
///
/// Previously each alert was appended to an unbounded persistent `Vec<String>`
/// with a broken (never-executed) trim, so storage grew without limit and no
/// contract event was emitted. The list is now a fixed-capacity ring buffer
/// (at most [`MAX_STATE_ALERTS`] entries), and a `state_alert` contract event
/// is published for every alert so off-chain monitoring is notified without
/// having to poll on-chain storage.
pub fn alert_on_inconsistency(env: &Env, message: &str) {
    let key = Symbol::new(env, STATE_ALERTS_KEY);
    let mut log: StateAlertLog = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(StateAlertLog {
            buffer: Vec::new(env),
            head: 0,
            count: 0,
        });

    let msg = String::from_str(env, message);

    if log.count < MAX_STATE_ALERTS {
        // Buffer not yet full: append and grow toward the cap.
        log.buffer.push_back(msg.clone());
        log.count += 1;
    } else {
        // Buffer full: overwrite the oldest entry and advance the head, which
        // is an O(1) ring-buffer rotation (no full-Vec rebuild).
        let head = log.head;
        log.buffer.set(head, msg.clone());
        log.head = (head + 1) % MAX_STATE_ALERTS;
    }

    env.storage().persistent().set(&key, &log);
    extend_validation_ttl(env, &key);

    // Emit a contract event so external monitoring is notified immediately,
    // independent of the bounded on-chain ring buffer.
    let mut topics: Vec<Symbol> = Vec::new(env);
    topics.push_back(Symbol::new(env, "state_alert"));
    env.events().publish(topics, msg);
}

/// Get state alerts in chronological (oldest-first) order from the ring buffer.
///
/// Returns `ContractError::InvalidInput` if the ring buffer is inconsistent
/// with its recorded `count`/`head` (an index cannot be read), rather than
/// panicking.
pub fn get_state_alerts(env: &Env) -> Result<Vec<String>, ContractError> {
    let key = Symbol::new(env, STATE_ALERTS_KEY);
    let log: StateAlertLog = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(StateAlertLog {
            buffer: Vec::new(env),
            head: 0,
            count: 0,
        });

    if env.storage().persistent().has(&key) {
        extend_validation_ttl(env, &key);
    }

    let mut out = Vec::new(env);
    let cap = log.buffer.len();
    if cap == 0 {
        return Ok(out);
    }
    for i in 0..log.count {
        // Once full, `head` points at the oldest live entry and we wrap around
        // `cap` (= MAX_STATE_ALERTS). Before the buffer is full, `head` is 0
        // and `cap` equals `count`, so this simply reads 0..count in order.
        let idx = (log.head + i) % cap;
        let alert = log.buffer.get(idx).ok_or(ContractError::InvalidInput)?;
        out.push_back(alert);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{contract, contractimpl, Address, Env, String};

    /// Dummy contract: persistent/instance storage can only be touched from
    /// inside a registered contract's context (`Env::as_contract`).
    #[contract]
    struct StateValidationTestContract;

    #[contractimpl]
    impl StateValidationTestContract {}

    fn new_env() -> (Env, Address) {
        let env = Env::default();
        let id = env.register_contract(None, StateValidationTestContract);
        (env, id)
    }

    /// Issue #1947: the stored alert log must be capped at MAX_STATE_ALERTS no
    /// matter how many alerts are written, and it must retain the most recent
    /// alerts (dropping the oldest).
    #[test]
    fn test_state_alerts_are_capped() {
        let (env, id) = new_env();
        env.as_contract(&id, || {
            // Fill the ring buffer to capacity with "old" alerts.
            for _ in 0..MAX_STATE_ALERTS {
                alert_on_inconsistency(&env, "old");
            }
            let alerts = get_state_alerts(&env).unwrap();
            assert_eq!(alerts.len(), MAX_STATE_ALERTS);

            // Overflow the cap: the 20 oldest "old" alerts are evicted and replaced
            // by "new" alerts, so the total stays at the cap.
            for _ in 0..20 {
                alert_on_inconsistency(&env, "new");
            }
            let alerts = get_state_alerts(&env).unwrap();
            assert_eq!(alerts.len(), MAX_STATE_ALERTS, "alert count must be capped");

            // Chronological order: the 30 surviving "old" alerts come first,
            // followed by the 20 most recent "new" alerts.
            for i in 0..30 {
                assert_eq!(alerts.get(i).unwrap(), String::from_str(&env, "old"));
            }
            for i in 30..MAX_STATE_ALERTS {
                assert_eq!(alerts.get(i).unwrap(), String::from_str(&env, "new"));
            }
        });
    }

    /// Issue #2178: `log_validation` trims history with checked access. Writing
    /// exactly one entry past the 100-entry retention window must succeed and
    /// keep the most recent 100 entries (the boundary index is read, not
    /// unwrapped).
    #[test]
    fn test_log_validation_trims_at_boundary_without_panicking() {
        let (env, id) = new_env();
        env.as_contract(&id, || {
            let make = |checked_at: u64| ValidationResult {
                is_valid: true,
                errors: Vec::new(&env),
                warnings: Vec::new(&env),
                checked_at,
            };

            for t in 0..101u64 {
                assert_eq!(log_validation(&env, &make(t)), Ok(()));
            }

            let history = get_validation_history(&env);
            assert_eq!(history.len(), 100);
            assert_eq!(history.get(0).unwrap().checked_at, 1);
            assert_eq!(history.get(99).unwrap().checked_at, 100);
        });
    }

    /// Issue #2178: reading the alert ring buffer at its exact capacity boundary
    /// (buffer full, head wrapped to 0) returns every entry in order.
    #[test]
    fn test_get_state_alerts_at_full_capacity_boundary() {
        let (env, id) = new_env();
        env.as_contract(&id, || {
            for _ in 0..MAX_STATE_ALERTS {
                alert_on_inconsistency(&env, "only");
            }
            let alerts = get_state_alerts(&env).unwrap();
            assert_eq!(alerts.len(), MAX_STATE_ALERTS);
            assert_eq!(alerts.get(MAX_STATE_ALERTS - 1).unwrap(), String::from_str(&env, "only"));
        });
    }
}

/// Issue #2169: validation records must survive a ledger advance past the default TTL.
#[cfg(test)]
mod ttl_tests {
    use super::*;
    use crate::QuorumProofContract;
    use soroban_sdk::testutils::Ledger;

    /// Advance the ledger past the default persistent TTL of the test env.
    /// A record that was never extended expires at this point.
    fn advance_past_default_ttl(env: &Env) {
        let default_ttl = env.ledger().get().min_persistent_entry_ttl;
        env.ledger()
            .with_mut(|li| li.sequence_number += default_ttl + 1);
    }

    #[test]
    fn alert_log_entry_survives_ledger_advance() {
        let env = Env::default();
        let contract_id = env.register_contract(None, QuorumProofContract);
        env.as_contract(&contract_id, || {
            alert_on_inconsistency(&env, "credential count mismatch");

            advance_past_default_ttl(&env);

            let alerts = get_state_alerts(&env);
            assert_eq!(alerts.len(), 1);
            assert_eq!(
                alerts.get(0).expect("alert 0 must exist"),
                String::from_str(&env, "credential count mismatch")
            );
        });
    }

    #[test]
    fn checkpoint_survives_ledger_advance() {
        let env = Env::default();
        let contract_id = env.register_contract(None, QuorumProofContract);
        env.as_contract(&contract_id, || {
            let checkpoint = create_checkpoint(&env, 3, 2, 1);
            store_checkpoint(&env, &checkpoint);

            advance_past_default_ttl(&env);

            let stored = get_last_checkpoint(&env).expect("checkpoint must survive");
            assert_eq!(stored.credential_count, 3);
            assert_eq!(stored.slice_count, 2);
            assert_eq!(stored.attestation_count, 1);
        });
    }
}
