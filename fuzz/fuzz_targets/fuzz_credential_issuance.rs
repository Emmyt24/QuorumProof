#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use quorum_proof::{QuorumProofContract, QuorumProofContractClient};
use soroban_sdk::{testutils::Address as _, Address, Bytes, Env};

/// Fuzz input specifically targeting issue_credential with edge cases
///
/// This fuzz target focuses on:
/// - Various metadata hash sizes and formats
/// - Boundary conditions for credential_type
/// - Expiration timestamp edge cases
/// - ID assignment uniqueness
#[derive(Arbitrary, Debug)]
struct CredentialIssuanceFuzzInput {
    // Metadata variations
    metadata_size: u8,
    metadata_pattern: u8,

    // Credential type variations
    credential_type: u32,

    // Expiration variations
    expires_at: Option<u64>,

    // Multiple issuances to test ID assignment
    issuance_count: u8,
}

fuzz_target!(|input: CredentialIssuanceFuzzInput| {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, QuorumProofContract);
    let client = QuorumProofContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);

    client.initialize(&admin);
    let issuer = Address::generate(&env);
    let metadata = generate_metadata(input.metadata_size, input.metadata_pattern);
    let meta = Bytes::from_slice(&env, &metadata);

    // Keep the round-trip property within the contract's ten-year expiry window.
    let now = env.ledger().timestamp();
    let expires_at = input
        .expires_at
        .map(|ts| ts.clamp(now + 1, now + 315_360_000));
    let mut ids = std::collections::BTreeSet::new();

    for i in 0..input.issuance_count.clamp(1, 10) {
        let subject = Address::generate(&env);
        let credential_type = input.credential_type.wrapping_add(u32::from(i)).max(1);
        let id =
            client.issue_credential(&issuer, &subject, &credential_type, &meta, &expires_at, &0);
        assert!(ids.insert(id), "duplicate credential ID {id}");

        let credential = client.get_credential(&id);
        assert_eq!(credential.id, id);
        assert_eq!(credential.issuer, issuer);
        assert_eq!(credential.subject, subject);
        assert_eq!(credential.credential_type, credential_type);
        assert_eq!(credential.expires_at, expires_at);
        assert_eq!(credential.metadata_hash, meta);
        assert!(!credential.revoked);
    }
});

/// Generate metadata with various patterns for fuzzing
fn generate_metadata(size: u8, pattern: u8) -> Vec<u8> {
    // Map the largest input to the inclusive metadata size limit.
    // The upper bound matches MAX_METADATA_SIZE (256) enforced by
    // validate_transaction_size; the fuzz driver must stay within that
    // limit to exercise the success path rather than always hitting the
    // size-exceeded error.
    let size = usize::from(size) + 1;
    let mut metadata = std::vec![0u8; size];

    match pattern % 4 {
        0 => {
            // IPFS-like hash pattern
            for i in 0..size {
                metadata[i] = b"QmABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"[i % 38];
            }
        }
        1 => {
            // Hex-like pattern
            for i in 0..size {
                metadata[i] = b"0123456789abcdef"[i % 16];
            }
        }
        2 => {
            // Pseudo-random bytes
            for i in 0..size {
                metadata[i] = ((i as u8).wrapping_mul(pattern)).wrapping_add(i as u8);
            }
        }
        _ => {
            // Repeating pattern
            for i in 0..size {
                metadata[i] = pattern.wrapping_add(i as u8);
            }
        }
    }

    metadata
}
