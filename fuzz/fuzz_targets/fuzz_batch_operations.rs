#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quorum_proof::{ContractError, QuorumProofContract, QuorumProofContractClient};
use soroban_sdk::{testutils::Address as _, Address, Bytes, Env};

/// Fuzz testing for batch credential issuance operations at scale
///
/// This fuzz target focuses on:
/// - Batch issuance of credentials with random parameters
/// - Performance testing with various batch configurations
/// - Memory and storage efficiency under stress
/// - Identifying bottlenecks in batch operations
/// - Verifying data integrity across batches
#[derive(Arbitrary, Debug)]
struct BatchOperationsFuzzInput {
    // Batch size variations
    batch_size: u16,

    // Number of sequential batches to issue
    batch_iterations: u8,

    // Metadata complexity (affects per-credential processing)
    metadata_complexity: u8,

    // Credential type seed
    type_seed: u32,

    // Subject address variation pattern
    subject_pattern: u8,

    // Test configuration flags
    test_single_issuer: bool,
    test_multiple_issuers: bool,
    test_verification: bool,
}

fuzz_target!(|input: BatchOperationsFuzzInput| {
    if input.test_single_issuer || input.test_verification {
        run_batch(&input, test_single_issuer_batch);
    }
    if input.test_multiple_issuers {
        run_batch(&input, test_multiple_issuers_batch);
    }
    run_batch(&input, test_maximum_batch_size);
});

fn run_batch(
    input: &BatchOperationsFuzzInput,
    scenario: fn(&Env, &QuorumProofContractClient, &BatchOperationsFuzzInput),
) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register_contract(None, QuorumProofContract);
    let client = QuorumProofContractClient::new(&env, &id);
    client.initialize(&Address::generate(&env));
    scenario(&env, &client, input);
}

// Each issuance models a separate transaction. Keep the ledger state, but
// don't charge all previous calls against this invocation's budget.
fn issue(
    env: &Env,
    client: &QuorumProofContractClient,
    issuer: &Address,
    subject: &Address,
    credential_type: u32,
    metadata: &Bytes,
) -> Option<u64> {
    env.budget().reset_default();
    match client.try_issue_credential(issuer, subject, &credential_type, metadata, &None, &0) {
        Ok(Ok(id)) => Some(id),
        Err(Ok(error))
            if [
                ContractError::RateLimitExceeded,
                ContractError::PermissionDenied,
            ]
            .iter()
            .any(|code| error == soroban_sdk::Error::from_contract_error(*code as u32)) =>
        {
            None
        }
        other => panic!("unexpected batch issuance result: {other:?}"),
    }
}

/// Issue a batch and sample the records when verification is requested.
fn test_single_issuer_batch(
    env: &Env,
    client: &QuorumProofContractClient,
    input: &BatchOperationsFuzzInput,
) {
    let issuer = Address::generate(env);
    let mut issued = Vec::new();
    for i in 0..u32::from(input.batch_size).clamp(10, 100) {
        let subject = Address::generate(env);
        let credential_type = input.type_seed.wrapping_add(i).max(1);
        let metadata = generate_metadata_for_batch(input.metadata_complexity, i);
        let bytes = Bytes::from_slice(env, &metadata);
        if let Some(id) = issue(env, client, &issuer, &subject, credential_type, &bytes) {
            issued.push((id, subject, credential_type, bytes));
        }
    }
    assert_eq!(client.get_credential_count(), issued.len() as u64);

    // regression: #2019 — an accepted credential must remain readable even
    // when a later issuance fails. Sample by successful ID, not attempt index.
    if input.test_verification {
        let step = (issued.len() / 10).max(1);
        for (id, subject, credential_type, metadata) in issued.iter().step_by(step) {
            env.budget().reset_default();
            let credential = client.get_credential(id);
            assert_eq!(credential.id, *id);
            assert_eq!(credential.issuer, issuer);
            assert_eq!(&credential.subject, subject);
            assert_eq!(credential.credential_type, *credential_type);
            assert_eq!(&credential.metadata_hash, metadata);
            assert!(!credential.revoked);
        }
    }
}

/// Test multiple issuers issuing batches.
fn test_multiple_issuers_batch(
    env: &Env,
    client: &QuorumProofContractClient,
    input: &BatchOperationsFuzzInput,
) {
    let num_issuers = ((input.batch_iterations as usize) % 5).max(2);
    let batch_size = ((input.batch_size as usize) / num_issuers).clamp(5, 50);

    let mut total_issued = 0u64;

    for issuer_idx in 0..num_issuers {
        let issuer = Address::generate(env);

        for cred_idx in 0..batch_size {
            let subject = Address::generate(env);
            let credential_type = input
                .type_seed
                .wrapping_add(
                    (issuer_idx as u32)
                        .wrapping_mul(10_000)
                        .wrapping_add(cred_idx as u32),
                )
                .max(1);
            let metadata = generate_metadata_for_batch(
                input.metadata_complexity,
                (issuer_idx as u32)
                    .wrapping_mul(1_000)
                    .wrapping_add(cred_idx as u32),
            );
            let meta_bytes = Bytes::from_slice(env, &metadata);

            if issue(env, client, &issuer, &subject, credential_type, &meta_bytes).is_some() {
                total_issued += 1;
            }
        }
    }

    assert_eq!(client.get_credential_count(), total_issued);
}

/// Probe progressively larger batch sizes without hard rate-based assertions.
fn test_maximum_batch_size(
    env: &Env,
    client: &QuorumProofContractClient,
    input: &BatchOperationsFuzzInput,
) {
    let issuer = Address::generate(env);

    // regression: #2021 — check storage growth at each size even when
    // the issuer exhausts its quota partway through the sequence.
    for size in [10, 25, 50, 100] {
        let before = client.get_credential_count();
        let mut issued = 0;
        for i in 0..size {
            let subject = Address::generate(env);
            let credential_type = input.type_seed.wrapping_add(i).max(1);
            let metadata = generate_metadata_for_batch(input.metadata_complexity, i);
            let bytes = Bytes::from_slice(env, &metadata);
            if issue(env, client, &issuer, &subject, credential_type, &bytes).is_some() {
                issued += 1;
            }
        }
        assert_eq!(client.get_credential_count(), before + issued);
    }
}

/// Generate metadata bytes with varying size and pattern.
fn generate_metadata_for_batch(complexity: u8, seed: u32) -> std::vec::Vec<u8> {
    let size = match complexity % 4 {
        0 => 32,
        1 => 96,
        2 => 256,
        _ => 64,
    };

    let mut metadata = std::vec![0u8; size];
    let mut rng = seed;
    for byte in metadata.iter_mut() {
        rng = rng.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        *byte = ((rng >> 16) ^ (rng >> 8)) as u8;
    }
    metadata
}
