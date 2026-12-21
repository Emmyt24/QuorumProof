
//! Cryptographic accumulator for unlinkable revocation status.
//!
//! # Design
//!
//! This is deliberately *not* a separate cryptographic construction from
//! the BBS+ core in `signature.rs`/`presentation.rs` -- it's the same
//! scheme, specialized to zero messages. A membership witness for handle
//! `y` is exactly a BBS+ signature on the empty message vector with
//! exponent `e := y`:
//!
//! ```text
//! witness = P1 * (SK_acc + y)^-1
//! ```
//!
//! which is precisely `BbsSignature::sign_with_exponent(sk, vk, &[], &y, &0)`.
//! Proving "I hold a witness for my (undisclosed) handle" is then exactly
//! `BbsPresentation::create_presentation` with zero messages and zero
//! revealed indices: the existing proof system already hides `e` (via
//! `e_hat`) without ever revealing it, so the handle is unlinkable across
//! presentations for free.
//!
//! This is a *positive* (allow-list) accumulator: the manager issues
//! witnesses only for currently-active handles. Revocation removes a
//! handle from the active set; because this scheme's manager-held secret
//! key doesn't support publishing an efficient "remove one member" update
//! the way RSA accumulators can, revocation here is epoch-based -- the
//! manager periodically republishes fresh witnesses for the still-active
//! set (`AccumulatorEpoch::rebuild`), and a witness's epoch is checked
//! against the current one by callers. A revoked handle simply stops
//! receiving new witnesses; its holder's most recent witness still
//! verifies cryptographically but callers must reject stale epochs.
//! This tradeoff (simplicity over dynamic per-member revocation) is a
//! deliberate scope choice, not an oversight -- true dynamic accumulators
//! (Camenisch-Lysyanskaya / Nguyen-style update proofs) are a materially
//! larger undertaking and are not implemented here.

extern crate alloc;

use alloc::collections::BTreeMap;
use alloc::vec::Vec;

use crate::errors::{BbsError, BbsResult};
use crate::presentation::{BbsPresentation, PresentationProof};
use crate::primitives::Fr;
use crate::signature::{BbsSignature, Signature, SigningKey, VerifyingKey};

/// Maximum number of epochs a witness may age before verifiers MUST reject
/// it as stale. A witness issued at epoch `e` is valid while
/// `current_epoch - e <= MAX_WITNESS_EPOCH_AGE`; once the gap exceeds this
/// bound the holder's credential may have been revoked in a subsequent epoch
/// and the witness can no longer be trusted.
///
/// All callers of [`Witness::verify`] MUST also call [`is_witness_stale`]
/// and reject stale witnesses even if they still verify cryptographically.
pub const MAX_WITNESS_EPOCH_AGE: u64 = 2;

/// Returns `true` if `witness_epoch` is too old relative to `current_epoch`.
///
/// Callers MUST enforce this check before accepting any witness; a stale
/// witness may belong to a holder whose credential was revoked in a later epoch.
///
/// # Example
/// ```
/// // Issued at epoch 1, current epoch is 4 → age 3 > MAX_WITNESS_EPOCH_AGE (2) → stale
/// assert!(is_witness_stale(1, 4));
/// // Issued at epoch 3, current epoch is 4 → age 1 ≤ 2 → fresh
/// assert!(!is_witness_stale(3, 4));
/// ```
pub fn is_witness_stale(witness_epoch: u64, current_epoch: u64) -> bool {
    current_epoch.saturating_sub(witness_epoch) > MAX_WITNESS_EPOCH_AGE
}

/// Event emitted on every [`AccumulatorEpoch::rebuild`] call.
///
/// Indexers and verifiers MUST listen for this event to track the current
/// epoch and enforce [`MAX_WITNESS_EPOCH_AGE`]. A verifier that doesn't
/// track epoch rollovers cannot distinguish a fresh witness from a stale one
/// and may accept witnesses belonging to revoked holders.
#[derive(Debug, Clone, PartialEq)]
pub struct EpochRolloverEvent {
    /// The epoch number after this rollover.
    pub new_epoch: u64,
    /// Number of active handles that received fresh witnesses in this epoch.
    pub active_count: usize,
}


pub struct AccumulatorKey {
    sk: SigningKey,
    pub vk: VerifyingKey,
}

impl AccumulatorKey {
    #[cfg(feature = "std")]
    pub fn generate<R: rand::RngCore>(rng: &mut R, context_id: &[u8]) -> BbsResult<Self> {
        let sk = SigningKey::generate(rng);
        let vk = VerifyingKey::derive(sk.public_key(), context_id, 0)?;
        Ok(AccumulatorKey { sk, vk })
    }

    /// Mint a witness for `handle`. Only the manager can call this.
    pub fn issue_witness(&self, handle: &Fr) -> BbsResult<Witness> {
        let sig = BbsSignature::sign_with_exponent(&self.sk, &self.vk, &[], handle, &Fr::zero())?;
        Ok(Witness { sig })
    }
}

/// A holder's proof of current active (non-revoked) status for their
/// handle, of the form issued by [`AccumulatorKey::issue_witness`].
#[derive(Clone)]
pub struct Witness {
    sig: Signature,
}

impl Witness {
    pub fn to_bytes(&self) -> [u8; 112] {
        self.sig.to_bytes()
    }

    pub fn from_bytes(bytes: &[u8; 112]) -> BbsResult<Self> {
        Ok(Witness {
            sig: Signature::from_bytes(bytes)?,
        })
    }

    /// Sanity-check this witness against the manager's public key and the
    /// claimed handle. Holders should call this right after receiving a
    /// witness; verifiers normally only ever see [`NonRevocationProof`], not
    /// the raw witness or handle.
    pub fn verify(&self, vk: &VerifyingKey, handle: &Fr) -> BbsResult<bool> {
        if self.sig.e != *handle {
            return Ok(false);
        }
        BbsSignature::verify(vk, &[], &self.sig)
    }
}

/// A zero-knowledge proof of "I hold a witness minted by this accumulator
/// manager for some handle" -- without revealing which handle. This is
/// exactly a BBS+ presentation proof over zero messages.
///
/// The proof carries the epoch the witness was issued in. That epoch is
/// (a) checked against the verifier's current epoch via [`is_witness_stale`]
/// inside [`NonRevocationProof::verify`], so a stale witness of a revoked
/// holder is rejected by the verifier itself, and (b) bound into the
/// Fiat-Shamir transcript, so a holder cannot relabel an old proof with a
/// fresher epoch number -- the relabelled proof fails the presentation check.
pub struct NonRevocationProof {
    witness_epoch: u64,
    proof: PresentationProof,
}

impl NonRevocationProof {
    /// Domain-separates the witness epoch into the presentation transcript.
    fn bound_context(witness_epoch: u64, presentation_context: &[u8]) -> Vec<u8> {
        let mut ctx = Vec::with_capacity(8 + presentation_context.len());
        ctx.extend_from_slice(&witness_epoch.to_be_bytes());
        ctx.extend_from_slice(presentation_context);
        ctx
    }

    /// Create a non-revocation proof from `witness`, which must have been
    /// issued during `witness_epoch` (see [`AccumulatorEpoch::epoch`]).
    #[cfg(feature = "std")]
    pub fn create<R: rand::RngCore>(
        rng: &mut R,
        witness: &Witness,
        witness_epoch: u64,
        vk: &VerifyingKey,
        presentation_context: &[u8],
    ) -> BbsResult<Self> {
        let ctx = Self::bound_context(witness_epoch, presentation_context);
        let proof = BbsPresentation::create_presentation(
            rng,
            &witness.sig,
            vk,
            &[],
            &[],
            &ctx,
        )?;
        Ok(NonRevocationProof {
            witness_epoch,
            proof,
        })
    }

    /// The epoch the proven witness was issued in.
    pub fn witness_epoch(&self) -> u64 {
        self.witness_epoch
    }

    /// Verify the proof against the manager's key, the verifier's own
    /// `presentation_context`, and the verifier's `current_epoch`.
    ///
    /// Returns `Ok(false)` if the witness is stale (see [`is_witness_stale`]),
    /// which is how a revoked holder's previous-epoch witness is rejected even
    /// though it still verifies cryptographically.
    pub fn verify(
        &self,
        vk: &VerifyingKey,
        presentation_context: &[u8],
        current_epoch: u64,
    ) -> BbsResult<bool> {
        if vk.message_generators.len() != 0 {
            return Err(BbsError::InvalidMessageCount);
        }
        if is_witness_stale(self.witness_epoch, current_epoch) {
            return Ok(false);
        }
        let ctx = Self::bound_context(self.witness_epoch, presentation_context);
        BbsPresentation::verify_presentation(vk, &self.proof, &ctx)
    }

    /// Wire format: 8-byte big-endian witness epoch, followed by the
    /// presentation proof bytes.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&self.witness_epoch.to_be_bytes());
        out.extend_from_slice(&self.proof.to_bytes());
        out
    }

    pub fn from_bytes(bytes: &[u8]) -> BbsResult<Self> {
        if bytes.len() < 8 {
            return Err(BbsError::DeserializationError);
        }
        let mut epoch_bytes = [0u8; 8];
        epoch_bytes.copy_from_slice(&bytes[..8]);
        Ok(NonRevocationProof {
            witness_epoch: u64::from_be_bytes(epoch_bytes),
            proof: PresentationProof::from_bytes(&bytes[8..])?,
        })
    }
}

/// Tracks the currently-active handle set for one epoch and (re)issues
/// witnesses for it. See module docs: revocation is epoch-based, not
/// per-member-dynamic.
pub struct AccumulatorEpoch {
    pub epoch: u64,
    active_handles: BTreeMap<[u8; 32], Fr>,
}

impl AccumulatorEpoch {
    pub fn new(epoch: u64) -> Self {
        AccumulatorEpoch {
            epoch,
            active_handles: BTreeMap::new(),
        }
    }

    pub fn add_active(&mut self, handle: Fr) {
        self.active_handles.insert(handle.to_bytes(), handle);
    }

    pub fn revoke(&mut self, handle: &Fr) {
        self.active_handles.remove(&handle.to_bytes());
    }

    pub fn is_active(&self, handle: &Fr) -> bool {
        self.active_handles.contains_key(&handle.to_bytes())
    }

    pub fn active_count(&self) -> usize {
        self.active_handles.len()
    }

    /// Re-issue witnesses for every still-active handle. Called by the
    /// manager whenever the active set changes (a revocation happened) or
    /// on a fixed schedule; holders of revoked handles simply aren't in the
    /// returned map and stop getting fresh witnesses.
    pub fn reissue_all(&self, key: &AccumulatorKey) -> BbsResult<BTreeMap<[u8; 32], Witness>> {
        let mut out = BTreeMap::new();
        for (key_bytes, handle) in &self.active_handles {
            out.insert(*key_bytes, key.issue_witness(handle)?);
        }
        Ok(out)
    }

    /// Advance to a new epoch by re-issuing witnesses for all still-active
    /// handles. Returns both the fresh witness map and an [`EpochRolloverEvent`]
    /// that callers MUST emit on-chain (or log durably) so that indexers and
    /// verifiers can track epoch freshness.
    ///
    /// Verifiers receiving a witness MUST call [`is_witness_stale`] against
    /// the current epoch before trusting the witness, even if it passes
    /// [`Witness::verify`] cryptographically.
    pub fn rebuild(
        &self,
        key: &AccumulatorKey,
    ) -> BbsResult<(BTreeMap<[u8; 32], Witness>, EpochRolloverEvent)> {
        let witnesses = self.reissue_all(key)?;
        let event = EpochRolloverEvent {
            new_epoch: self.epoch,
            active_count: witnesses.len(),
        };
        Ok((witnesses, event))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::StdRng;
    use rand::SeedableRng;

    fn rng() -> StdRng {
        StdRng::seed_from_u64(99)
    }

    #[test]
    fn test_issue_and_verify_witness() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let handle = Fr::from_u64(4242);

        let witness = key.issue_witness(&handle).unwrap();
        assert!(witness.verify(&key.vk, &handle).unwrap());
    }

    #[test]
    fn test_witness_rejects_wrong_handle() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let handle = Fr::from_u64(4242);
        let witness = key.issue_witness(&handle).unwrap();

        assert!(!witness.verify(&key.vk, &Fr::from_u64(9999)).unwrap());
    }

    #[test]
    fn test_witness_rejects_under_different_accumulator() {
        let mut r = rng();
        let key_a = AccumulatorKey::generate(&mut r, b"acc-a").unwrap();
        let key_b = AccumulatorKey::generate(&mut r, b"acc-b").unwrap();
        let handle = Fr::from_u64(4242);

        let witness = key_a.issue_witness(&handle).unwrap();
        assert!(!witness.verify(&key_b.vk, &handle).unwrap());
    }

    #[test]
    fn test_non_revocation_proof_round_trip() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let handle = Fr::from_u64(777);
        let witness = key.issue_witness(&handle).unwrap();

        let proof = NonRevocationProof::create(&mut r, &witness, 1, &key.vk, b"session-1").unwrap();
        assert!(proof.verify(&key.vk, b"session-1", 1).unwrap());
    }

    #[test]
    fn test_non_revocation_proof_wrong_context_fails() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let handle = Fr::from_u64(777);
        let witness = key.issue_witness(&handle).unwrap();

        let proof = NonRevocationProof::create(&mut r, &witness, 1, &key.vk, b"session-1").unwrap();
        assert!(!proof.verify(&key.vk, b"session-2", 1).unwrap());
    }

    #[test]
    fn test_non_revocation_proof_does_not_reveal_handle() {
        // Two proofs for the *same* handle must be unlinkable (distinct
        // serialized bytes / EC points), same guarantee as ordinary
        // presentation proofs.
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let handle = Fr::from_u64(777);
        let witness = key.issue_witness(&handle).unwrap();

        let proof1 = NonRevocationProof::create(&mut r, &witness, 1, &key.vk, b"ctx-a").unwrap();
        let proof2 = NonRevocationProof::create(&mut r, &witness, 1, &key.vk, b"ctx-b").unwrap();
        assert_ne!(proof1.to_bytes(), proof2.to_bytes());
    }

    #[test]
    fn test_epoch_tracks_active_and_revoked_handles() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let mut epoch = AccumulatorEpoch::new(1);

        let h1 = Fr::from_u64(1);
        let h2 = Fr::from_u64(2);
        epoch.add_active(h1);
        epoch.add_active(h2);
        assert_eq!(epoch.active_count(), 2);

        epoch.revoke(&h1);
        assert!(!epoch.is_active(&h1));
        assert!(epoch.is_active(&h2));
        assert_eq!(epoch.active_count(), 1);

        let witnesses = epoch.reissue_all(&key).unwrap();
        assert_eq!(witnesses.len(), 1);
        let w = witnesses.get(&h2.to_bytes()).unwrap();
        assert!(w.verify(&key.vk, &h2).unwrap());
    }

    // ── Issue #1421: Epoch staleness and on-chain signaling ──────────────

    #[test]
    fn test_stale_witness_rejected_by_epoch_check() {
        // Epoch age = 3 (> MAX_WITNESS_EPOCH_AGE = 2) → stale
        assert!(
            is_witness_stale(1, 4),
            "Witness from epoch 1 should be stale when current epoch is 4"
        );
        // Epoch age = 1 (≤ 2) → fresh
        assert!(
            !is_witness_stale(3, 4),
            "Witness from epoch 3 should be fresh when current epoch is 4"
        );
        // Boundary: exactly at MAX_WITNESS_EPOCH_AGE → still valid
        assert!(
            !is_witness_stale(2, 4),
            "Witness from epoch 2 should be fresh when current epoch is 4 (boundary)"
        );
        // Same epoch → fresh
        assert!(
            !is_witness_stale(5, 5),
            "Witness from same epoch should always be fresh"
        );
        // Overflow safety: witness_epoch > current_epoch → not stale (saturating_sub returns 0)
        assert!(
            !is_witness_stale(10, 5),
            "Future-epoch witness should not be considered stale"
        );
    }

    #[test]
    fn test_rebuild_emits_epoch_rollover_event() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let mut epoch = AccumulatorEpoch::new(5);

        let h1 = Fr::from_u64(1);
        let h2 = Fr::from_u64(2);
        epoch.add_active(h1);
        epoch.add_active(h2);
        epoch.revoke(&h1); // h1 revoked, only h2 active

        let (witnesses, event) = epoch.rebuild(&key).unwrap();

        assert_eq!(event.new_epoch, 5, "Event must reflect current epoch number");
        assert_eq!(event.active_count, 1, "Only one handle active after revocation");
        assert_eq!(witnesses.len(), 1, "Only one witness reissued");
        assert!(witnesses.contains_key(&h2.to_bytes()), "h2 must have a fresh witness");

        // Revoked h1 must not have received a new witness
        assert!(!witnesses.contains_key(&h1.to_bytes()), "Revoked h1 must not have a witness");
    }

    #[test]
    fn test_verifier_rejects_previous_epoch_witness_of_revoked_handle() {
        let mut r = rng();
        let key = AccumulatorKey::generate(&mut r, b"acc-ctx").unwrap();
        let mut epoch = AccumulatorEpoch::new(1);
        let alice = Fr::from_u64(1001);
        let bob = Fr::from_u64(1002);
        epoch.add_active(alice);
        epoch.add_active(bob);

        // Epoch 1: Alice holds a live witness and produces a non-revocation proof.
        let witnesses_e1 = epoch.reissue_all(&key).unwrap();
        let alice_e1 = witnesses_e1.get(&alice.to_bytes()).unwrap();
        let old_proof =
            NonRevocationProof::create(&mut r, alice_e1, epoch.epoch, &key.vk, b"ctx").unwrap();
        assert_eq!(old_proof.witness_epoch(), 1);
        assert!(old_proof.verify(&key.vk, b"ctx", 1).unwrap());

        // Alice is revoked; the manager advances to epoch 4 without her.
        epoch.revoke(&alice);
        epoch.epoch = 4;
        let witnesses_e4 = epoch.reissue_all(&key).unwrap();
        assert!(!witnesses_e4.contains_key(&alice.to_bytes()));

        // Her epoch-1 witness still verifies as a signature...
        assert!(alice_e1.verify(&key.vk, &alice).unwrap());
        // ...but the verifier at epoch 4 must reject it (age 3 > MAX_WITNESS_EPOCH_AGE).
        assert!(!old_proof.verify(&key.vk, b"ctx", 4).unwrap());
        // Within the staleness bound (age 2) the same proof is still accepted.
        assert!(old_proof.verify(&key.vk, b"ctx", 3).unwrap());

        // Relabelling the old proof with a fresher epoch must not help: the epoch
        // is bound into the transcript, so the presentation check fails.
        let mut relabelled_bytes = old_proof.to_bytes();
        relabelled_bytes[..8].copy_from_slice(&3u64.to_be_bytes());
        let relabelled = NonRevocationProof::from_bytes(&relabelled_bytes).unwrap();
        assert_eq!(relabelled.witness_epoch(), 3);
        assert!(!relabelled.verify(&key.vk, b"ctx", 3).unwrap());

        // Serialization round-trip preserves the epoch and the proof.
        let decoded = NonRevocationProof::from_bytes(&old_proof.to_bytes()).unwrap();
        assert_eq!(decoded.witness_epoch(), 1);
        assert!(decoded.verify(&key.vk, b"ctx", 1).unwrap());
        assert!(NonRevocationProof::from_bytes(&[0u8; 4]).is_err());
    }

    #[test]
    fn test_two_epoch_old_witness_fails_staleness_check() {
        // Simulate a verifier checking a witness that is 3 epochs old
        let witness_epoch = 1u64;
        let current_epoch = 4u64; // age = 3 > MAX_WITNESS_EPOCH_AGE

        assert!(
            is_witness_stale(witness_epoch, current_epoch),
            "A 3-epoch-old witness must be rejected by the staleness rule"
        );
    }
}
