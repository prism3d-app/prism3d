//! A software passkey for integration tests (ADR 0004), using real P-256 keys and signatures.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// One passkey, held the way a phone or password manager holds it.
pub struct Authenticator {
    key: SigningKey,
    pub credential_id: Vec<u8>,
    pub user: Vec<u8>,
    counter: u32,
    /// A synced passkey, such as one in iCloud Keychain, always reports a counter of zero.
    pub synced: bool,
    origin: String,
}

impl Authenticator {
    /// Generates a fresh passkey for the browser's origin.
    ///
    /// # Panics
    /// Fails the test if key or credential ID generation fails.
    pub fn new(origin: &str) -> Self {
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).expect("generate passkey secret");
        let mut credential_id = vec![0u8; 16];
        getrandom::fill(&mut credential_id).expect("generate credential ID");
        Authenticator {
            key: SigningKey::from_slice(&secret).expect("P-256 signing key"),
            credential_id,
            user: Vec::new(),
            counter: 0,
            synced: false,
            origin: origin.to_string(),
        }
    }

    /// Answers `navigator.credentials.create` with a passkey for the user the options name.
    ///
    /// # Panics
    /// Fails the test on invalid registration options or an oversized credential.
    pub fn create(&mut self, options: &Value) -> Value {
        let options = &options["publicKey"];
        let user = options["user"]["id"].as_str().expect("user handle");
        self.user = URL_SAFE_NO_PAD.decode(user).expect("base64url user handle");
        let client_data = self.client_data("webauthn.create", &options["challenge"]);
        let point = self.key.verifying_key().to_sec1_point(false);
        let point = point.as_bytes();
        let mut cose = vec![0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20];
        cose.extend(&point[1..33]);
        cose.extend([0x22, 0x58, 0x20]);
        cose.extend(&point[33..65]);
        let mut auth_data = self.auth_data(options["rp"]["id"].as_str().expect("RP ID"), 0x45);
        auth_data.extend([0u8; 16]);
        let length = u16::try_from(self.credential_id.len()).expect("credential ID length");
        auth_data.extend(length.to_be_bytes());
        auth_data.extend(&self.credential_id);
        auth_data.extend(cose);
        let mut attestation = vec![0xa3];
        attestation.extend(text("fmt"));
        attestation.extend(text("none"));
        attestation.extend(text("attStmt"));
        attestation.push(0xa0);
        attestation.extend(text("authData"));
        attestation.extend(bytes(&auth_data));
        json!({
            "id": URL_SAFE_NO_PAD.encode(&self.credential_id),
            "rawId": URL_SAFE_NO_PAD.encode(&self.credential_id),
            "type": "public-key",
            "response": {
                "attestationObject": URL_SAFE_NO_PAD.encode(attestation),
                "clientDataJSON": URL_SAFE_NO_PAD.encode(client_data),
            },
            "clientExtensionResults": {},
        })
    }

    /// Answers `navigator.credentials.get` by signing its challenge.
    ///
    /// # Panics
    /// Fails the test if the options lack a relying party ID.
    pub fn get(&mut self, options: &Value) -> Value {
        let options = &options["publicKey"];
        let client_data = self.client_data("webauthn.get", &options["challenge"]);
        let auth_data = self.auth_data(options["rpId"].as_str().expect("RP ID"), 0x05);
        let mut signed = auth_data.clone();
        signed.extend(Sha256::digest(&client_data));
        let signature: Signature = self.key.sign(&signed);
        json!({
            "id": URL_SAFE_NO_PAD.encode(&self.credential_id),
            "rawId": URL_SAFE_NO_PAD.encode(&self.credential_id),
            "type": "public-key",
            "response": {
                "authenticatorData": URL_SAFE_NO_PAD.encode(auth_data),
                "clientDataJSON": URL_SAFE_NO_PAD.encode(client_data),
                "signature": URL_SAFE_NO_PAD.encode(signature.to_der().as_bytes()),
                "userHandle": URL_SAFE_NO_PAD.encode(&self.user),
            },
            "clientExtensionResults": {},
        })
    }

    /// Encodes the browser's client data for this ceremony.
    fn client_data(&self, kind: &str, challenge: &Value) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "type": kind,
            "challenge": challenge,
            "origin": self.origin,
            "crossOrigin": false,
        }))
        .expect("serialize WebAuthn client data")
    }

    /// The site's hash, flags (user present and verified, plus any given) and the next counter.
    fn auth_data(&mut self, rp_id: &str, flags: u8) -> Vec<u8> {
        if !self.synced {
            self.counter += 1;
        }
        let mut data = Sha256::digest(rp_id.as_bytes()).to_vec();
        data.push(flags);
        data.extend(self.counter.to_be_bytes());
        data
    }
}

/// A CBOR text string.
fn text(value: &str) -> Vec<u8> {
    let mut out = vec![0x60 | u8::try_from(value.len()).expect("CBOR field name length")];
    out.extend(value.as_bytes());
    out
}

/// A CBOR byte string.
fn bytes(value: &[u8]) -> Vec<u8> {
    let mut out = vec![0x59];
    let length = u16::try_from(value.len()).expect("CBOR byte string length");
    out.extend(length.to_be_bytes());
    out.extend(value);
    out
}
