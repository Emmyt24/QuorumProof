#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quorum_proof::{QuorumProofContract, QuorumProofContractClient};
use soroban_sdk::{testutils::Address as _, Address, Bytes, Env, Vec as SorobanVec};

/// Fuzz input targeting verification operations and edge cases
#[derive(Arbitrary, Debug)]
struct VerificationFuzzInput {
    num_credentials: u8,
    num_slices: u8,
    proof_size: u8,
    slice_threshold: u8,
    claim_variations: u8,
    /// Fuzz the attestation value (true/false) to exercise both paths.
    attestation_value: bool,
}

fuzz_target!(|input: VerificationFuzzInput| {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, QuorumProofContract);
    let client = QuorumProofContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.initialize(&admin)
    }));

    let cred_count = (input.num_credentials as usize).clamp(1, 5);
    let slice_count = (input.num_slices as usize).clamp(1, 3);
    let threshold = u32::from(input.slice_threshold).clamp(1, 5);
    let vote_count = 1 + u32::from(input.claim_variations) % threshold;
    let metadata = Bytes::from_slice(&env, &generate_fuzzy_metadata(input.proof_size));
    let mut credential_ids = Vec::new();
    for i in 0..cred_count {
        env.budget().reset_default();
        let id = client.issue_credential(
            &Address::generate(&env),
            &Address::generate(&env),
            &(i as u32 + 1),
            &metadata,
            &None,
            &0,
        );
        credential_ids.push(id);
    }

    // regression: #2018 — use disjoint slices so previous votes cannot
    // satisfy this slice's threshold. Negative votes are recorded but carry
    // no weight toward quorum.
    for _ in 0..slice_count {
        env.budget().reset_default();
        let mut attestors = SorobanVec::new(&env);
        let mut weights = SorobanVec::new(&env);
        for _ in 0..threshold {
            attestors.push_back(Address::generate(&env));
            weights.push_back(1u32);
        }
        let slice_id =
            client.create_slice(&Address::generate(&env), &attestors, &weights, &threshold);
        for id in &credential_ids {
            for attestor in attestors.iter().take(vote_count as usize) {
                env.budget().reset_default();
                client.attest(&attestor, id, &slice_id, &input.attestation_value, &None);
                assert!(client.get_attestors(id).contains(&attestor));
            }
            assert_eq!(
                client.is_attested(id, &slice_id),
                input.attestation_value && vote_count == threshold,
            );
        }
    }
});

fn generate_fuzzy_metadata(size: u8) -> Vec<u8> {
    // Clamp to [1, 512] — lower bound avoids the "metadata_hash cannot be
    // empty" rejection in issue_credential; upper bound is a reasonable
    // maximum for fuzzing without exceeding any size limits.
    let meta_size = (size as usize).clamp(1, 512);
    let mut metadata = vec![0u8; meta_size];

    for i in 0..meta_size {
        metadata[i] = ((i as u8).wrapping_mul(size)).wrapping_add(i as u8);
    }
    metadata
}
