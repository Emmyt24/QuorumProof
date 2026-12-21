#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quorum_proof::{QuorumProofContract, QuorumProofContractClient};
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
    let size = usize::from(input.batch_size).clamp(10, 100);
    if input.test_single_issuer {
        exercise_batches(&input, 1, size, false);
    }
    if input.test_multiple_issuers {
        let issuers = usize::from(input.batch_iterations).clamp(2, 5);
        exercise_batches(&input, issuers, (size / issuers).max(5), false);
    }
    if input.test_verification {
        exercise_batches(&input, 1, size, true);
    }

    // Isolate each probe so earlier batches cannot consume its issuer quota.
    for size in [10, 25, 50, 100] {
        exercise_batches(&input, 1, size, false);
    }
});

fn exercise_batches(
    input: &BatchOperationsFuzzInput,
    issuer_count: usize,
    batch_size: usize,
    verify: bool,
) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, QuorumProofContract);
    let client = QuorumProofContractClient::new(&env, &contract_id);
    client.initialize(&Address::generate(&env));

    let mut ids = std::collections::BTreeSet::new();
    let mut samples = Vec::new();
    let mut subjects = Vec::<Address>::new();
    for issuer_index in 0..issuer_count {
        let issuer = Address::generate(&env);
        for i in 0..batch_size {
            // Each issuance is a separate transaction with its own Soroban budget.
            env.budget().reset_default();
            let subject = if issuer_index > 0 && input.subject_pattern % 2 == 1 {
                subjects[i].clone()
            } else {
                Address::generate(&env)
            };
            if issuer_index == 0 {
                subjects.push(subject.clone());
            }
            let seed = (issuer_index * batch_size + i) as u32;
            let credential_type = input.type_seed.wrapping_add(seed).max(1);
            let metadata = generate_metadata_for_batch(input.metadata_complexity, seed);
            let meta = Bytes::from_slice(&env, &metadata);
            let id = client.issue_credential(&issuer, &subject, &credential_type, &meta, &None, &0);
            assert!(ids.insert(id), "duplicate batch credential ID {id}");
            if verify && i % (batch_size / 10).max(1) == 0 {
                samples.push((id, issuer.clone(), subject, credential_type, meta));
            }
        }
    }

    env.budget().reset_default();
    assert_eq!(client.get_credential_count(), ids.len() as u64);
    for (id, issuer, subject, credential_type, meta) in samples {
        env.budget().reset_default();
        let credential = client.get_credential(&id);
        assert_eq!(credential.issuer, issuer);
        assert_eq!(credential.subject, subject);
        assert_eq!(credential.credential_type, credential_type);
        assert_eq!(credential.metadata_hash, meta);
        assert!(!credential.revoked);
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
