use soroban_sdk::{contracttype, Env, Symbol};

use crate::{EXTENDED_TTL, STANDARD_TTL};

/// Semantic versioning for contracts
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

impl Version {
    pub fn new(major: u32, minor: u32, patch: u32) -> Self {
        Version { major, minor, patch }
    }

    pub fn current() -> Self {
        Version::new(1, 0, 0)
    }

    pub fn is_compatible_with(&self, other: &Version) -> bool {
        // Same major version = compatible
        self.major == other.major
    }

    pub fn to_string(&self) -> String {
        format!("{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Contract version metadata stored in persistent storage
#[contracttype]
#[derive(Clone)]
pub struct ContractVersionMetadata {
    pub version: Version,
    pub deployed_at: u64,
    pub previous_version: Option<Version>,
}

const CONTRACT_VERSION_KEY: &str = "contract_version";
const VERSION_HISTORY_KEY: &str = "version_history";

/// Issue #2168: extend the TTL of a persistent version entry.
///
/// Called on every write and on every read of a version record. Without it the
/// entry expires after the default persistent TTL, and `get_contract_version`
/// silently falls back to `Version::current()`, which hides the real version.
fn extend_version_ttl(env: &Env, key: &Symbol) {
    env.storage()
        .persistent()
        .extend_ttl(key, STANDARD_TTL, EXTENDED_TTL);
}

pub fn get_contract_version(env: &Env) -> Version {
    let key = Symbol::new(env, CONTRACT_VERSION_KEY);
    match env.storage().persistent().get::<Symbol, Version>(&key) {
        Some(version) => {
            extend_version_ttl(env, &key);
            version
        }
        None => Version::current(),
    }
}

pub fn set_contract_version(env: &Env, version: Version) {
    let key = Symbol::new(env, CONTRACT_VERSION_KEY);
    env.storage().persistent().set(&key, &version);
    extend_version_ttl(env, &key);
}

pub fn get_version_history(env: &Env) -> soroban_sdk::Vec<ContractVersionMetadata> {
    let key = Symbol::new(env, VERSION_HISTORY_KEY);
    match env
        .storage()
        .persistent()
        .get::<Symbol, soroban_sdk::Vec<ContractVersionMetadata>>(&key)
    {
        Some(history) => {
            extend_version_ttl(env, &key);
            history
        }
        None => soroban_sdk::Vec::new(env),
    }
}

pub fn add_version_to_history(env: &Env, version: Version, previous_version: Option<Version>) {
    let mut history = get_version_history(env);
    let metadata = ContractVersionMetadata {
        version: version.clone(),
        deployed_at: env.ledger().timestamp(),
        previous_version,
    };
    history.push_back(metadata);
    let key = Symbol::new(env, VERSION_HISTORY_KEY);
    env.storage().persistent().set(&key, &history);
    extend_version_ttl(env, &key);
}

/// Upgrade compatibility matrix
#[contracttype]
#[derive(Clone)]
pub struct UpgradeCompatibility {
    pub from_version: Version,
    pub to_version: Version,
    pub is_compatible: bool,
    pub migration_required: bool,
}

const COMPATIBILITY_MATRIX_KEY: &str = "upgrade_compatibility";

pub fn check_upgrade_compatibility(env: &Env, from: &Version, to: &Version) -> bool {
    // Same major version is always compatible
    if from.major == to.major {
        return true;
    }
    
    // Check custom compatibility matrix
    let key = Symbol::new(env, COMPATIBILITY_MATRIX_KEY);
    if let Some(matrix) = env.storage()
        .persistent()
        .get::<Symbol, soroban_sdk::Vec<UpgradeCompatibility>>(&key)
    {
        extend_version_ttl(env, &key);
        for compat in matrix.iter() {
            if compat.from_version == *from && compat.to_version == *to {
                return compat.is_compatible;
            }
        }
    }
    
    false
}

pub fn register_compatibility(
    env: &Env,
    from: Version,
    to: Version,
    is_compatible: bool,
    migration_required: bool,
) {
    let mut matrix = env.storage()
        .persistent()
        .get::<Symbol, soroban_sdk::Vec<UpgradeCompatibility>>(
            &Symbol::new(env, COMPATIBILITY_MATRIX_KEY),
        )
        .unwrap_or_else(|| soroban_sdk::Vec::new(env));

    let compat = UpgradeCompatibility {
        from_version: from,
        to_version: to,
        is_compatible,
        migration_required,
    };
    matrix.push_back(compat);

    let key = Symbol::new(env, COMPATIBILITY_MATRIX_KEY);
    env.storage().persistent().set(&key, &matrix);
    extend_version_ttl(env, &key);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::QuorumProofContract;
    use soroban_sdk::testutils::Ledger;

    /// Advance the ledger past the default persistent TTL of the test env.
    /// An entry that was never extended expires at this point.
    fn advance_past_default_ttl(env: &Env) {
        let default_ttl = env.ledger().get().min_persistent_entry_ttl;
        env.ledger()
            .with_mut(|li| li.sequence_number += default_ttl + 1);
    }

    /// Issue #2168: the stored version survives a ledger advance past the default TTL.
    #[test]
    fn version_survives_ledger_advance_past_default_ttl() {
        let env = Env::default();
        let contract_id = env.register_contract(None, QuorumProofContract);
        env.as_contract(&contract_id, || {
            set_contract_version(&env, Version::new(2, 3, 4));

            advance_past_default_ttl(&env);

            assert_eq!(get_contract_version(&env), Version::new(2, 3, 4));
        });
    }

    /// Issue #2168: each upgrade re-extends the TTL, so the new version survives
    /// even when the previous write would already have expired.
    #[test]
    fn upgrade_reextends_version_ttl() {
        let env = Env::default();
        let contract_id = env.register_contract(None, QuorumProofContract);
        env.as_contract(&contract_id, || {
            set_contract_version(&env, Version::new(1, 0, 0));

            advance_past_default_ttl(&env);
            set_contract_version(&env, Version::new(1, 1, 0));

            advance_past_default_ttl(&env);

            assert_eq!(get_contract_version(&env), Version::new(1, 1, 0));
        });
    }

    /// Issue #2168: version history survives a ledger advance past the default TTL.
    #[test]
    fn version_history_survives_ledger_advance_past_default_ttl() {
        let env = Env::default();
        let contract_id = env.register_contract(None, QuorumProofContract);
        env.as_contract(&contract_id, || {
            add_version_to_history(&env, Version::new(1, 0, 0), None);

            advance_past_default_ttl(&env);

            let history = get_version_history(&env);
            assert_eq!(history.len(), 1);
            assert_eq!(history.get(0).expect("entry 0 must exist").version, Version::new(1, 0, 0));
        });
    }
}
