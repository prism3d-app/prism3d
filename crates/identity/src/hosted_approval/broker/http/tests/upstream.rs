use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
};

use axum::{
    Form, Json, Router,
    extract::{Path, Query, State},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use http::{HeaderMap, StatusCode, header};
use jsonwebtoken::{
    Algorithm, EncodingKey, Header,
    jwk::{Jwk, PublicKeyUse},
};
use rand_chacha::{ChaCha8Rng, rand_core::SeedableRng};
use rsa::{PrivateKey, pkcs1::EncodeRsaPrivateKey};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use super::{
    Providers, clock_time,
    tls::{Loopback, Server},
    url,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Fault {
    #[default]
    None,
    GoogleNonce,
    GoogleAudience,
    GoogleIssuer,
    GoogleExpiry,
    GoogleKey,
    GoogleSignature,
    GithubScope,
    GithubId,
    Outage,
}

#[derive(Default)]
struct Issuer {
    grants: Mutex<HashMap<Uuid, Authorization>>,
    fault: Mutex<Fault>,
    github_reads: AtomicUsize,
    clock: Arc<AtomicU64>,
}

pub(super) struct Fake {
    server: Server,
    issuer: Arc<Issuer>,
}

impl Fake {
    pub(super) async fn start(clock: Arc<AtomicU64>) -> Self {
        tokio::task::spawn_blocking(|| {
            google_signer(false);
            google_signer(true);
        })
        .await
        .unwrap();
        let issuer = Arc::new(Issuer {
            clock,
            ..Issuer::default()
        });
        let router = Router::new()
            .route("/{provider}/authorize", get(authorize))
            .route("/{provider}/token", post(token))
            .route("/google/keys", get(google_keys))
            .route("/github/user", get(github_user))
            .with_state(Arc::clone(&issuer));
        let server = Loopback::bind().await.serve(router);
        Self { server, issuer }
    }

    pub(super) fn providers(&self) -> Providers {
        Providers::disposable(self.client(), &url(self.server.address()))
    }

    pub(super) fn client(&self) -> reqwest::Client {
        self.server.client().0
    }

    pub(super) fn fault(&self, fault: Fault) {
        *self.issuer.fault.lock().unwrap() = fault;
    }
}

#[derive(Deserialize)]
struct Authorization {
    response_type: String,
    client_id: String,
    redirect_uri: Url,
    state: Uuid,
    code_challenge: String,
    code_challenge_method: String,
    scope: String,
    nonce: Option<String>,
}

async fn authorize(
    State(issuer): State<Arc<Issuer>>,
    Path(provider): Path<String>,
    Query(auth): Query<Authorization>,
) -> Redirect {
    assert_eq!(auth.client_id, format!("{provider}-fixture"));
    assert_eq!(auth.response_type, "code");
    assert_eq!(auth.code_challenge_method, "S256");
    assert_eq!(auth.code_challenge.len(), 43);
    assert_eq!(
        auth.redirect_uri.path(),
        format!("/approvals/callback/{provider}")
    );
    assert_eq!(auth.redirect_uri.query(), None);
    match provider.as_str() {
        "google" => {
            assert_eq!(auth.scope, "openid profile");
            assert_eq!(auth.nonce.as_deref().map(str::len), Some(32));
        }
        "github" => {
            assert_eq!(auth.scope, "");
            assert_eq!(auth.nonce, None);
        }
        _ => panic!("unknown provider in fixture"),
    }
    let mut callback = auth.redirect_uri.clone();
    let code = Uuid::new_v4();
    callback
        .query_pairs_mut()
        .append_pair("state", &auth.state.to_string())
        .append_pair("code", &code.to_string());
    issuer.grants.lock().unwrap().insert(code, auth);
    Redirect::to(callback.as_str())
}

#[derive(Deserialize)]
struct TokenRequest {
    grant_type: String,
    client_id: String,
    client_secret: String,
    redirect_uri: Url,
    code: Uuid,
    code_verifier: String,
}

async fn token(
    State(issuer): State<Arc<Issuer>>,
    Path(provider): Path<String>,
    Form(form): Form<TokenRequest>,
) -> Response {
    let auth = issuer
        .grants
        .lock()
        .unwrap()
        .remove(&form.code)
        .expect("unused code from fixture");
    assert_eq!(form.grant_type, "authorization_code");
    assert_eq!(form.client_secret, "fixture-only");
    assert_eq!(form.client_id, auth.client_id);
    assert_eq!(form.client_id, format!("{provider}-fixture"));
    assert_eq!(form.redirect_uri, auth.redirect_uri);
    assert_eq!(
        auth.code_challenge,
        URL_SAFE_NO_PAD.encode(Sha256::digest(form.code_verifier))
    );
    let fault = *issuer.fault.lock().unwrap();
    if fault == Fault::Outage {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    match provider.as_str() {
        "google" => Json(google_token(
            auth.nonce.unwrap(),
            fault,
            clock_time(&issuer.clock).unix_seconds(),
        ))
        .into_response(),
        "github" => Json(json!({
            "access_token": "fixture-access-token",
            "scope": if fault == Fault::GithubScope { "repo" } else { "" },
            "token_type": "bearer"
        }))
        .into_response(),
        _ => panic!("unknown provider in fixture"),
    }
}

fn google_token(nonce: String, fault: Fault, now: u64) -> Value {
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some(
        if fault == Fault::GoogleKey {
            "unknown"
        } else {
            "google"
        }
        .into(),
    );
    let mut claims = json!({
        "iss": "https://accounts.google.com", "aud": "google-fixture", "sub": "42",
        "nonce": nonce, "iat": now - 2, "exp": now + 200, "auth_time": now - 3,
        "email": "identity@example.invalid", "name": "Not a local name"
    });
    match fault {
        Fault::GoogleNonce => claims["nonce"] = json!("not-the-request-nonce"),
        Fault::GoogleAudience => claims["aud"] = json!("other-fixture-client"),
        Fault::GoogleIssuer => claims["iss"] = json!("https://untrusted.invalid"),
        Fault::GoogleExpiry => claims["exp"] = json!(now),
        _ => {}
    }
    let key = google_signer(fault == Fault::GoogleSignature);
    json!({
        "id_token": jsonwebtoken::encode(&header, &claims, key).unwrap(),
        "access_token": "oidc-fixture-discard",
    })
}

fn google_signer(wrong: bool) -> &'static EncodingKey {
    static VALID: OnceLock<EncodingKey> = OnceLock::new();
    static WRONG: OnceLock<EncodingKey> = OnceLock::new();
    let slot = if wrong { &WRONG } else { &VALID };
    slot.get_or_init(|| {
        // Deterministic, disposable issuer keys. No captured provider credentials or PEM files.
        let mut rng = ChaCha8Rng::seed_from_u64(u64::from(wrong));
        let key = PrivateKey::new(&mut rng, 2048).unwrap();
        EncodingKey::from_rsa_der(key.to_pkcs1_der().unwrap().as_bytes())
    })
}

async fn google_keys() -> Json<Value> {
    let mut key = Jwk::from_encoding_key(google_signer(false), Algorithm::RS256).unwrap();
    key.common.key_id = Some("google".into());
    key.common.public_key_use = Some(PublicKeyUse::Signature);
    Json(json!({ "keys": [key] }))
}

async fn github_user(State(issuer): State<Arc<Issuer>>, headers: HeaderMap) -> Json<Value> {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer fixture-access-token"
    );
    assert_eq!(headers[header::USER_AGENT], "prism3d-identity");
    let attempt = issuer.github_reads.fetch_add(1, Ordering::Relaxed);
    let id = if *issuer.fault.lock().unwrap() == Fault::GithubId {
        json!("42")
    } else {
        json!(42)
    };
    Json(
        json!({ "id": id, "login": format!("renamed-{attempt}"), "email": "identity@example.invalid" }),
    )
}
