//! Contract Version Migration Path (Issue #915)
//!
//! Implements `migrate_to_v2()` with data transformation and validation.
//! Provides seamless upgrade path for schema changes while ensuring
//! backward compatibility and data integrity.

use soroban_sdk::{contracttype, panic_with_error, Address, Bytes, Env, String, Symbol, Vec};

use crate::{migration, ContractError, Credential, DataKey, EXTENDED_TTL, STANDARD_TTL};

/// Version tag written to each credential once it passes the V1→V2 transform (Issue #1731).
const V2_VERSION_TAG: &str = "v2";

/// Schema version identifier
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum SchemaVersion {
    V1 = 1,
    V2 = 2,
}

impl SchemaVersion {
    pub fn as_u32(self) -> u32 {
        match self {
            SchemaVersion::V1 => 1,
            SchemaVersion::V2 => 2,
        }
    }

    pub fn from_u32(n: u32) -> Option<SchemaVersion> {
        match n {
            1 => Some(SchemaVersion::V1),
            2 => Some(SchemaVersion::V2),
            _ => None,
        }
    }
}

/// Migration checkpoint to track progress
#[contracttype]
#[derive(Clone)]
pub struct MigrationCheckpoint {
    pub from_version: SchemaVersion,
    pub to_version: SchemaVersion,
    pub total_items: u64,
    pub migrated_items: u64,
    pub skipped_items: u64,
    pub failed_items: u64,
    pub started_at: u64,
    pub last_updated_at: u64,
    pub completed_at: Option<u64>,
    pub status: MigrationStatus,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MigrationStatus {
    NotStarted = 0,
    InProgress = 1,
    Paused = 2,
    Completed = 3,
    Failed = 4,
}

/// Storage keys for migration
#[contracttype]
#[derive(Clone)]
pub enum DataKeyMigrationV2 {
    /// Current schema version
    SchemaVersion,
    /// Migration checkpoint (single active migration)
    MigrationCheckpoint,
    /// Transformation rules (versioned)
    TransformationRules,
    /// Validation errors during migration, keyed by `MigrationJob::id`
    ValidationErrors(u32),
    /// V2 version tag for a credential, written by the V1→V2 transform (Issue #1731)
    CredentialVersionTag(u64),
}

/// Issue #2167: TTL policy for migration records.
///
/// Every persistent record the migration writes goes through `persist_record`, which
/// extends the entry's TTL to the contract's standard persistent window
/// (`STANDARD_TTL` threshold, `EXTENDED_TTL` target) right after the write. Without this,
/// migration records (schema version, checkpoints, validation errors and V2 version tags)
/// expire on the ledger and the migrated data becomes unreadable.
fn persist_record<K, V>(env: &Env, key: &K, value: &V)
where
    K: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
    V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>,
{
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, STANDARD_TTL, EXTENDED_TTL);
}

/// Get current schema version
pub fn get_schema_version(env: &Env) -> SchemaVersion {
    let key = DataKeyMigrationV2::SchemaVersion;
    env.storage()
        .persistent()
        .get::<DataKeyMigrationV2, u32>(&key)
        .and_then(SchemaVersion::from_u32)
        .unwrap_or(SchemaVersion::V1)
}

/// Set schema version
fn set_schema_version(env: &Env, version: SchemaVersion) {
    let key = DataKeyMigrationV2::SchemaVersion;
    persist_record(env, &key, &version.as_u32());
}

/// Issue #1731: Read the V2 version tag the transform wrote for a credential, if any.
pub fn get_credential_version_tag(env: &Env, credential_id: u64) -> Option<String> {
    env.storage()
        .persistent()
        .get(&DataKeyMigrationV2::CredentialVersionTag(credential_id))
}

/// Every migration entry point is admin-only. The caller must be the stored admin,
/// not merely an address that can authorize itself.
fn require_stored_admin(env: &Env, admin: &Address) {
    let stored: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .unwrap_or_else(|| panic_with_error!(env, ContractError::MigrationNotInitialized));
    assert!(stored == *admin, "unauthorized");
}

/// Initialize migration infrastructure
pub fn init_migration_v2(env: &Env) {
    set_schema_version(env, SchemaVersion::V1);
}

/// Begin V1→V2 migration
/// Returns migration job ID for tracking
pub fn start_migration_v1_to_v2(env: &Env, admin: &Address) -> u32 {
    let current = get_schema_version(env);
    if current != SchemaVersion::V1 {
        panic_with_error!(env, ContractError::MigrationNotSupported);
    }

    admin.require_auth();
    require_stored_admin(env, admin);

    // Credential ids are 1..=CredentialCount, so the snapshot is the live count.
    let total_items: u64 = env
        .storage()
        .instance()
        .get::<DataKey, u64>(&DataKey::CredentialCount)
        .unwrap_or(0u64);

    // Start chunked migration job using existing migration infrastructure
    let job = migration::start_job(
        env,
        2, // migration job id = 2 (V1→V2)
        1, // migration kind = 1 (metadata schema)
        total_items,
    );

    let now = env.ledger().timestamp();
    // With nothing to migrate the job is already complete, so the schema can move now.
    let empty = total_items == 0;
    let checkpoint = MigrationCheckpoint {
        from_version: SchemaVersion::V1,
        to_version: SchemaVersion::V2,
        total_items,
        migrated_items: 0,
        skipped_items: 0,
        failed_items: 0,
        started_at: now,
        last_updated_at: now,
        completed_at: if empty { Some(now) } else { None },
        status: if empty {
            MigrationStatus::Completed
        } else {
            MigrationStatus::InProgress
        },
    };
    if empty {
        set_schema_version(env, SchemaVersion::V2);
    }

    let key = DataKeyMigrationV2::MigrationCheckpoint;
    persist_record(env, &key, &checkpoint);

    job.id
}

/// Perform one chunk of the V1→V2 migration
/// This is called repeatedly by an off-chain orchestrator until complete
pub fn migrate_chunk_v1_to_v2(env: &Env, admin: &Address, chunk_size: u32) -> MigrationCheckpoint {
    let current = get_schema_version(env);
    if current != SchemaVersion::V1 {
        panic_with_error!(env, ContractError::MigrationInvalidState);
    }

    admin.require_auth();
    require_stored_admin(env, admin);

    // Get the migration job
    let job = migration::get_job(env, 2).unwrap_or_else(|| {
        panic_with_error!(env, ContractError::MigrationInvalidState);
    });

    if job.is_completed() {
        panic_with_error!(env, ContractError::MigrationInvalidState);
    }

    // Get checkpoint
    let key = DataKeyMigrationV2::MigrationCheckpoint;
    let mut checkpoint = env
        .storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
        .unwrap_or_else(|| {
            panic_with_error!(env, ContractError::MigrationCheckpointNotFound);
        });

    let clamped_size = migration::clamp_chunk_size(chunk_size);

    // Process chunk:
    // 1. Load credentials from job.cursor to job.cursor + clamped_size
    // 2. Transform each credential (V1 schema → V2 schema)
    // 3. Validate transformed data
    // 4. Write back to storage
    // 5. Update checkpoint

    let mut migrated = 0u64;
    let mut skipped = 0u64;
    let mut failed = 0u64;
    let mut errors: Vec<(u64, String)> = Vec::new(env);

    // Simulate processing (in real implementation, would iterate credentials)
    for i in 0..clamped_size as u64 {
        let credential_id = job.cursor + i;
        if credential_id > job.total_items {
            break;
        }

        match transform_credential_v1_to_v2(env, credential_id) {
            Ok(()) => {
                migrated += 1;
            }
            Err(err) => {
                failed += 1;
                errors.push_back((credential_id, err));
            }
        }
    }

    // Advance migration job
    let updated_job = migration::advance(
        env,
        job,
        clamped_size as u64,
        migrated,
        skipped,
    );

    // Update checkpoint
    checkpoint.migrated_items += migrated;
    checkpoint.skipped_items += skipped;
    checkpoint.failed_items += failed;
    checkpoint.last_updated_at = env.ledger().timestamp();

    if updated_job.is_completed() {
        checkpoint.status = if failed > 0 {
            MigrationStatus::Failed
        } else {
            MigrationStatus::Completed
        };
        checkpoint.completed_at = Some(env.ledger().timestamp());

        // If migration succeeded, update schema version
        if checkpoint.status == MigrationStatus::Completed {
            set_schema_version(env, SchemaVersion::V2);
        }
    }

    persist_record(env, &key, &checkpoint);

    // Log any validation errors
    // Append rather than overwrite, so failures from earlier chunks are kept.
    if !errors.is_empty() {
        let error_key = DataKeyMigrationV2::ValidationErrors(updated_job.id);
        let mut all_errors: Vec<(u64, String)> = env
            .storage()
            .persistent()
            .get(&error_key)
            .unwrap_or(Vec::new(env));
        for entry in errors.iter() {
            all_errors.push_back(entry);
        }
        persist_record(env, &error_key, &all_errors);
    }

    checkpoint
}

/// Transform a single credential from V1 to V2 schema (Issue #1731).
///
/// The V1 record is validated first. A record that fails validation returns `Err`,
/// and the chunk loop records it in `ValidationErrors` and counts it as failed.
/// A valid record gets the V2 version tag. The tag is also the idempotency marker,
/// so a replayed chunk does not transform the same credential twice.
fn transform_credential_v1_to_v2(env: &Env, credential_id: u64) -> Result<(), String> {
    let credential: Credential = env
        .storage()
        .instance()
        .get(&DataKey::Credential(credential_id))
        .ok_or_else(|| String::from_str(env, "credential not found"))?;

    if credential.id != credential_id {
        return Err(String::from_str(env, "credential id mismatch"));
    }
    if credential.credential_type == 0 {
        return Err(String::from_str(env, "credential_type must be greater than 0"));
    }
    if credential.metadata_hash.is_empty() {
        return Err(String::from_str(env, "metadata_hash is empty"));
    }

    let key = DataKeyMigrationV2::CredentialVersionTag(credential_id);
    if env.storage().persistent().has(&key) {
        return Ok(());
    }
    persist_record(env, &key, &String::from_str(env, V2_VERSION_TAG));
    Ok(())
}

/// Validate migrated data integrity
/// Ensures V2 schema is consistent
pub fn validate_migration_integrity(env: &Env) -> bool {
    let current = get_schema_version(env);
    if current != SchemaVersion::V2 {
        return false;
    }

    let key = DataKeyMigrationV2::MigrationCheckpoint;
    if let Some(checkpoint) = env
        .storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
    {
        checkpoint.status == MigrationStatus::Completed && checkpoint.failed_items == 0
    } else {
        false
    }
}

/// Get migration status
pub fn get_migration_status(env: &Env) -> Option<MigrationCheckpoint> {
    let key = DataKeyMigrationV2::MigrationCheckpoint;
    env.storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
}

/// Pause ongoing migration
pub fn pause_migration(env: &Env, admin: &Address) {
    admin.require_auth();
    require_stored_admin(env, admin);

    let key = DataKeyMigrationV2::MigrationCheckpoint;
    if let Some(mut checkpoint) = env
        .storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
    {
        if checkpoint.status == MigrationStatus::InProgress {
            checkpoint.status = MigrationStatus::Paused;
            checkpoint.last_updated_at = env.ledger().timestamp();
            persist_record(env, &key, &checkpoint);
        }
    }
}

/// Resume paused migration
pub fn resume_migration(env: &Env, admin: &Address) {
    admin.require_auth();
    require_stored_admin(env, admin);

    let key = DataKeyMigrationV2::MigrationCheckpoint;
    if let Some(mut checkpoint) = env
        .storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
    {
        if checkpoint.status == MigrationStatus::Paused {
            checkpoint.status = MigrationStatus::InProgress;
            checkpoint.last_updated_at = env.ledger().timestamp();
            persist_record(env, &key, &checkpoint);
        }
    }
}

/// Rollback migration (restore to V1)
pub fn rollback_migration(env: &Env, admin: &Address) {
    admin.require_auth();
    require_stored_admin(env, admin);

    let key = DataKeyMigrationV2::MigrationCheckpoint;
    if let Some(checkpoint) = env
        .storage()
        .persistent()
        .get::<DataKeyMigrationV2, MigrationCheckpoint>(&key)
    {
        if checkpoint.status == MigrationStatus::InProgress
            || checkpoint.status == MigrationStatus::Paused
        {
            set_schema_version(env, SchemaVersion::V1);
            
            let mut updated = checkpoint.clone();
            updated.status = MigrationStatus::Failed;
            updated.last_updated_at = env.ledger().timestamp();
            persist_record(env, &key, &updated);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_schema_version_management() {
        let env = Env::default();
        let contract_id = env.register_contract(None, crate::QuorumProofContract);
        env.as_contract(&contract_id, || {
            init_migration_v2(&env);

            let version = get_schema_version(&env);
            assert_eq!(version, SchemaVersion::V1);

            set_schema_version(&env, SchemaVersion::V2);
            let version = get_schema_version(&env);
            assert_eq!(version, SchemaVersion::V2);
        });
    }

    #[test]
    fn test_schema_version_from_u32() {
        assert_eq!(SchemaVersion::from_u32(1), Some(SchemaVersion::V1));
        assert_eq!(SchemaVersion::from_u32(2), Some(SchemaVersion::V2));
        assert_eq!(SchemaVersion::from_u32(99), None);
    }

    #[test]
    fn test_migration_status_enum() {
        assert_eq!(
            MigrationStatus::NotStarted as u32,
            0u32
        );
        assert_eq!(
            MigrationStatus::InProgress as u32,
            1u32
        );
        assert_eq!(
            MigrationStatus::Completed as u32,
            3u32
        );
    }
}
