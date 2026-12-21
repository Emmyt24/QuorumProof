//! `bbs_signer` — JSON-over-stdio front end for the BBS+ signing and
//! selective-disclosure core. The api-server (Issues #2184, #2185) runs this
//! binary instead of re-implementing BBS+ in TypeScript.
//!
//! Protocol: one JSON request on stdin, one JSON response on stdout. On
//! failure the response is `{"error": "..."}` and the process exits with 1.
//!
//! The issuer secret key is read from the `BBS_ISSUER_SECRET_KEY` environment
//! variable (32 bytes, hex). It is never accepted on argv or echoed back.
//!
//! Operations:
//! - `public_key`: `{"op":"public_key"}` -> `{"public_key": hex96}`
//! - `sign`: `{"op":"sign","context_id":s,"messages":[s..]}`
//!   -> `{"signature": hex112, "public_key": hex96}`
//! - `present`: `{"op":"present","context_id":s,"public_key":hex96,
//!   "signature":hex112,"messages":[s..],"disclosed_indices":[u32..],
//!   "presentation_context":s}` -> `{"proof": hex}`
//! - `verify_signature`: `{"op":"verify_signature","context_id":s,
//!   "public_key":hex96,"signature":hex112,"messages":[s..]}` -> `{"valid": bool}`
//! - `verify`: `{"op":"verify","context_id":s,"public_key":hex96,
//!   "proof":hex,"presentation_context":s,"message_count":u32,
//!   "disclosed":[{"index":u32,"value":s}..]}` -> `{"valid": bool}`
//!
//! Messages are UTF-8 attribute values. Each one is mapped to a scalar with a
//! domain-separated SHA-256 wide reduction, so the signer and verifier agree on
//! the encoding without sharing any state.

use std::io::{self, Read, Write};

use bbs_plus_v1::{
    BbsPresentation, BbsSignature, Fr, PresentationProof, Signature, SigningKey, VerifyingKey, G2,
};
use rand::rngs::OsRng;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const MESSAGE_DOMAIN: &[u8] = b"QuorumProof-BBS-Attribute-v1";
const SECRET_KEY_ENV: &str = "BBS_ISSUER_SECRET_KEY";

fn attribute_scalar(value: &str) -> Fr {
    let mut wide = [0u8; 64];
    wide[..32].copy_from_slice(&attribute_digest(0, value));
    wide[32..].copy_from_slice(&attribute_digest(1, value));
    Fr::from_bytes_wide(&wide)
}

fn attribute_digest(counter: u8, value: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(MESSAGE_DOMAIN);
    hasher.update([counter]);
    hasher.update(value.as_bytes());
    hasher.finalize().into()
}

fn parse_fixed<const N: usize>(field: &str, hex_str: &str) -> Result<[u8; N], String> {
    let bytes = hex::decode(hex_str).map_err(|_| format!("{field} is not valid hex"))?;
    bytes
        .try_into()
        .map_err(|_| format!("{field} must be {N} bytes"))
}

fn str_field<'a>(req: &'a Value, name: &str) -> Result<&'a str, String> {
    req.get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{name} must be a string"))
}

fn messages_field(req: &Value) -> Result<Vec<Fr>, String> {
    let items = req
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| "messages must be an array".to_string())?;
    items
        .iter()
        .map(|v| {
            v.as_str()
                .map(attribute_scalar)
                .ok_or_else(|| "every message must be a string".to_string())
        })
        .collect()
}

fn verifying_key(req: &Value, message_count: u32) -> Result<VerifyingKey, String> {
    let pk_hex = str_field(req, "public_key")?;
    let pk = G2::from_bytes(&parse_fixed::<96>("public_key", pk_hex)?)
        .map_err(|e| format!("public_key is not a valid G2 point: {e:?}"))?;
    let context = str_field(req, "context_id")?;
    VerifyingKey::derive(pk, context.as_bytes(), message_count)
        .map_err(|e| format!("cannot derive verifying key: {e:?}"))
}

fn load_signing_key() -> Result<SigningKey, String> {
    let hex_str = std::env::var(SECRET_KEY_ENV)
        .map_err(|_| format!("{SECRET_KEY_ENV} is not set"))?;
    let bytes = parse_fixed::<32>(SECRET_KEY_ENV, hex_str.trim())?;
    let scalar = Fr::from_bytes(&bytes).map_err(|e| format!("invalid issuer secret: {e:?}"))?;
    SigningKey::from_scalar(scalar).map_err(|e| format!("invalid issuer secret: {e:?}"))
}

fn handle(req: &Value) -> Result<Value, String> {
    match str_field(req, "op")? {
        "public_key" => {
            let sk = load_signing_key()?;
            Ok(json!({ "public_key": hex::encode(sk.public_key().to_bytes()) }))
        }
        "sign" => {
            let sk = load_signing_key()?;
            let messages = messages_field(req)?;
            let vk = verifying_key_for_sk(req, &sk, messages.len() as u32)?;
            let sig = BbsSignature::sign(&mut OsRng, &sk, &vk, &messages)
                .map_err(|e| format!("signing failed: {e:?}"))?;
            Ok(json!({
                "signature": hex::encode(sig.to_bytes()),
                "public_key": hex::encode(sk.public_key().to_bytes()),
            }))
        }
        "present" => {
            let messages = messages_field(req)?;
            let vk = verifying_key(req, messages.len() as u32)?;
            let sig_bytes = parse_fixed::<112>("signature", str_field(req, "signature")?)?;
            let sig = Signature::from_bytes(&sig_bytes)
                .map_err(|e| format!("signature is malformed: {e:?}"))?;
            let indices = disclosed_indices(req)?;
            let context = str_field(req, "presentation_context")?;
            let proof = BbsPresentation::create_presentation(
                &mut OsRng,
                &sig,
                &vk,
                &messages,
                &indices,
                context.as_bytes(),
            )
            .map_err(|e| format!("presentation failed: {e:?}"))?;
            Ok(json!({ "proof": hex::encode(proof.to_bytes()) }))
        }
        "verify" => {
            let count = req
                .get("message_count")
                .and_then(Value::as_u64)
                .ok_or_else(|| "message_count must be an integer".to_string())?;
            let vk = verifying_key(req, count as u32)?;
            let proof_bytes = hex::decode(str_field(req, "proof")?)
                .map_err(|_| "proof is not valid hex".to_string())?;
            let proof = PresentationProof::from_bytes(&proof_bytes)
                .map_err(|e| format!("proof is malformed: {e:?}"))?;
            let context = str_field(req, "presentation_context")?;
            let proof_ok = BbsPresentation::verify_presentation(&vk, &proof, context.as_bytes())
                .map_err(|e| format!("verification failed: {e:?}"))?;

            // The disclosed values must be exactly the revealed set of the proof.
            let disclosed = req
                .get("disclosed")
                .and_then(Value::as_array)
                .ok_or_else(|| "disclosed must be an array".to_string())?;
            let mut values_match = disclosed.len() == proof.revealed_messages.len();
            for entry in disclosed {
                let index = entry
                    .get("index")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "disclosed index must be an integer".to_string())?;
                let value = entry
                    .get("value")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "disclosed value must be a string".to_string())?;
                let revealed = proof.revealed_messages.get(&(index as u32));
                values_match &= revealed
                    .map(|r| r.to_bytes() == attribute_scalar(value).to_bytes())
                    .unwrap_or(false);
            }
            Ok(json!({ "valid": proof_ok && values_match }))
        }
        "verify_signature" => {
            let messages = messages_field(req)?;
            let vk = verifying_key(req, messages.len() as u32)?;
            let sig_bytes = parse_fixed::<112>("signature", str_field(req, "signature")?)?;
            let sig = Signature::from_bytes(&sig_bytes)
                .map_err(|e| format!("signature is malformed: {e:?}"))?;
            let valid = BbsSignature::verify(&vk, &messages, &sig)
                .map_err(|e| format!("verification failed: {e:?}"))?;
            Ok(json!({ "valid": valid }))
        }
        other => Err(format!("unknown op: {other}")),
    }
}

/// Verifying key for signing: derived from the key's own public point, so the
/// caller never has to pass a public key that could disagree with the secret.
fn verifying_key_for_sk(req: &Value, sk: &SigningKey, count: u32) -> Result<VerifyingKey, String> {
    let context = str_field(req, "context_id")?;
    VerifyingKey::derive(sk.public_key(), context.as_bytes(), count)
        .map_err(|e| format!("cannot derive verifying key: {e:?}"))
}

fn disclosed_indices(req: &Value) -> Result<Vec<u32>, String> {
    req.get("disclosed_indices")
        .and_then(Value::as_array)
        .ok_or_else(|| "disclosed_indices must be an array".to_string())?
        .iter()
        .map(|v| {
            v.as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| "disclosed_indices must be u32 values".to_string())
        })
        .collect()
}

fn main() {
    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        fail(&format!("cannot read stdin: {e}"));
    }
    let req: Value = match serde_json::from_str(&input) {
        Ok(v) => v,
        Err(e) => fail(&format!("request is not valid JSON: {e}")),
    };
    match handle(&req) {
        Ok(out) => {
            let mut stdout = io::stdout().lock();
            let _ = writeln!(stdout, "{out}");
        }
        Err(msg) => fail(&msg),
    }
}

fn fail(msg: &str) -> ! {
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{}", json!({ "error": msg }));
    std::process::exit(1);
}
