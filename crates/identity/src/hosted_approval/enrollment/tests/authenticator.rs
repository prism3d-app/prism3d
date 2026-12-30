//! A disposable WebAuthn authenticator for local passkey ceremonies.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use webauthn_rs::prelude::RegisterPublicKeyCredential;

pub(in crate::hosted_approval) fn assertion(
    options: &Value,
    origin: &str,
    seed: u8,
    counter: u32,
) -> Value {
    let options = &options["publicKey"];
    let client_data = serde_json::to_vec(&json!({
        "type": "webauthn.get",
        "challenge": options["challenge"],
        "origin": origin,
        "crossOrigin": false,
    }))
    .unwrap();
    let mut data = Sha256::digest(options["rpId"].as_str().unwrap()).to_vec();
    data.push(0x05); // User present and verified.
    data.extend(counter.to_be_bytes());
    let mut signed = data.clone();
    signed.extend(Sha256::digest(&client_data));
    let key = SigningKey::from_slice(&[seed; 32]).unwrap();
    let signature: Signature = key.sign(&signed);
    let id = URL_SAFE_NO_PAD.encode([seed; 16]);
    json!({
        "id": id, "rawId": id, "type": "public-key",
        "response": {
            "authenticatorData": URL_SAFE_NO_PAD.encode(data),
            "clientDataJSON": URL_SAFE_NO_PAD.encode(client_data),
            "signature": URL_SAFE_NO_PAD.encode(signature.to_der().as_bytes()),
            "userHandle": null
        },
        "clientExtensionResults": {},
    })
}

pub(in crate::hosted_approval) fn register(
    options: &Value,
    origin: &str,
    seed: u8,
) -> RegisterPublicKeyCredential {
    let options = &options["publicKey"];
    let client_data = serde_json::to_vec(&json!({
        "type": "webauthn.create",
        "challenge": options["challenge"],
        "origin": origin,
        "crossOrigin": false,
    }))
    .unwrap();
    let public_key = SigningKey::from_slice(&[seed; 32]).unwrap();
    let point = public_key.verifying_key().to_sec1_point(false);
    let mut auth_data = Sha256::digest(options["rp"]["id"].as_str().unwrap()).to_vec();
    // User present, user verified and attested credential data included.
    auth_data.extend([0x45, 0, 0, 0, 0]);
    auth_data.extend([0; 16]); // AAGUID
    auth_data.extend([0, 16]); // Credential ID length
    auth_data.extend([seed; 16]);
    // COSE EC2 public key with P-256 coordinates and the ES256 algorithm.
    auth_data.extend([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]);
    auth_data.extend(&point.as_bytes()[1..33]);
    auth_data.extend([0x22, 0x58, 0x20]);
    auth_data.extend(&point.as_bytes()[33..65]);
    // CBOR none attestation, as requested by local WebAuthn registration.
    let mut attestation = b"\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58".to_vec();
    attestation.push(u8::try_from(auth_data.len()).unwrap());
    attestation.extend(auth_data);
    let id = URL_SAFE_NO_PAD.encode([seed; 16]);
    serde_json::from_value(json!({
        "id": id,
        "rawId": id,
        "type": "public-key",
        "response": {
            "attestationObject": URL_SAFE_NO_PAD.encode(attestation),
            "clientDataJSON": URL_SAFE_NO_PAD.encode(client_data),
        },
        "clientExtensionResults": {},
    }))
    .unwrap()
}
