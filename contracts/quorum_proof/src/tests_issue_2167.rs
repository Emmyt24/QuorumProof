/// Tests for Issue #2167: persistent records written by the V1→V2 migration must have
/// their TTL extended, so they remain readable after the ledger advances past the
/// default persistent TTL.
#[cfg(test)]
mod tests_migration_record_ttl {
    use super::*;
    use crate::migration_v2::{self, DataKeyMigrationV2, MigrationStatus};
    use soroban_sdk::testutils::Ledger;

    /// Larger than the testutils default persistent entry TTL (4096 ledgers), so an
    /// entry written without an `extend_ttl` would have expired by now.
    const LEDGERS_PAST_DEFAULT_TTL: u32 = 5_000;

    struct Fixture<'a> {
        env: Env,
        client: QuorumProofContractClient<'a>,
        contract_id: Address,
        admin: Address,
        issuer: Address,
        subject: Address,
    }

    fn setup<'a>() -> Fixture<'a> {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, QuorumProofContract);
        let client = QuorumProofContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        client.init_migration_v2(&admin);

        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        Fixture {
            env,
            client,
            contract_id,
            admin,
            issuer,
            subject,
        }
    }

    fn issue(f: &Fixture, credential_type: u32, tag: &[u8]) -> u64 {
        let metadata = Bytes::from_slice(&f.env, tag);
        f.client
            .issue_credential(&f.issuer, &f.subject, &credential_type, &metadata, &None, &0u64)
    }

    fn advance_ledgers(f: &Fixture, ledgers: u32) {
        f.env.ledger().with_mut(|li| {
            li.sequence_number += ledgers;
        });
    }

    fn version_tag(f: &Fixture, credential_id: u64) -> Option<String> {
        f.env.as_contract(&f.contract_id, || {
            migration_v2::get_credential_version_tag(&f.env, credential_id)
        })
    }

    fn checkpoint(f: &Fixture) -> Option<migration_v2::MigrationCheckpoint> {
        f.env.as_contract(&f.contract_id, || migration_v2::get_migration_status(&f.env))
    }

    fn validation_errors(f: &Fixture, job_id: u32) -> Option<Vec<(u64, String)>> {
        f.env.as_contract(&f.contract_id, || {
            f.env
                .storage()
                .persistent()
                .get(&DataKeyMigrationV2::ValidationErrors(job_id))
        })
    }

    #[test]
    fn test_migrated_version_tags_survive_past_default_ttl() {
        let f = setup();
        let ids = [
            issue(&f, 1, b"degree_hash"),
            issue(&f, 2, b"license_hash"),
            issue(&f, 3, b"employment_hash"),
        ];

        f.client.start_migration_v1_to_v2(&f.admin);
        while !f.client.validate_migration_integrity() {
            f.client.migrate_chunk_v1_to_v2(&f.admin, &10u32);
        }

        advance_ledgers(&f, LEDGERS_PAST_DEFAULT_TTL);

        for id in ids {
            assert_eq!(
                version_tag(&f, id),
                Some(String::from_str(&f.env, "v2")),
                "version tag for credential {id} expired",
            );
        }
    }

    #[test]
    fn test_migration_checkpoint_and_schema_version_survive_past_default_ttl() {
        let f = setup();
        issue(&f, 1, b"degree_hash");

        f.client.start_migration_v1_to_v2(&f.admin);
        while !f.client.validate_migration_integrity() {
            f.client.migrate_chunk_v1_to_v2(&f.admin, &10u32);
        }

        advance_ledgers(&f, LEDGERS_PAST_DEFAULT_TTL);

        let status = checkpoint(&f).expect("migration checkpoint expired");
        assert_eq!(status.status, MigrationStatus::Completed);
        assert_eq!(f.client.get_schema_version(), 2);
    }

    #[test]
    fn test_validation_errors_survive_past_default_ttl() {
        let f = setup();
        let bad = issue(&f, 1, b"will_be_corrupted");
        // Corrupt the stored record so the V1→V2 transform rejects it.
        f.env.as_contract(&f.contract_id, || {
            let mut credential: Credential = f
                .env
                .storage()
                .instance()
                .get(&DataKey::Credential(bad))
                .unwrap();
            credential.credential_type = 0;
            f.env
                .storage()
                .instance()
                .set(&DataKey::Credential(bad), &credential);
        });

        let job_id = f.client.start_migration_v1_to_v2(&f.admin);
        f.client.migrate_chunk_v1_to_v2(&f.admin, &10u32);

        advance_ledgers(&f, LEDGERS_PAST_DEFAULT_TTL);

        let errors = validation_errors(&f, job_id).expect("validation errors expired");
        assert_eq!(errors.len(), 1);
        assert_eq!(errors.get(0).unwrap().0, bad);
    }
}
