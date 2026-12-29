//! Disposable broker with pre-verified registrations and simulated provider evidence.

use std::collections::{BTreeMap, HashMap, HashSet};

use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation};
use p256::SecretKey;
use p256::pkcs8::EncodePrivateKey;
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use super::super::*;

pub(in crate::hosted_approval) const ISSUER: &str = "https://identity.invalid/";
pub(super) const ENDPOINT: &str = "https://identity.invalid/approvals/poll";
pub(in crate::hosted_approval) const HOME_SUBJECT: u128 = 101;
pub(in crate::hosted_approval) const CLUB_SUBJECT: u128 = 102;
pub(in crate::hosted_approval) const GITHUB_SUBJECT: u128 = 103;
const BROKER_KEY_ID: &str = "identity-key";

pub(in crate::hosted_approval) fn time(seconds: u64) -> ServerTime {
    ServerTime::from_unix_seconds(seconds)
}

pub(in crate::hosted_approval) fn keys(seed: u8) -> (EncodingKey, DecodingKey) {
    // Fixed, disposable test keys constructed with the library, not deployment credentials.
    let key = SecretKey::from_slice(&[seed; 32]).expect("fixture key");
    let private = key.to_pkcs8_der().expect("PKCS#8");
    let public = key.public_key().to_sec1_bytes();
    (
        EncodingKey::from_ec_der(private.as_bytes()),
        DecodingKey::from_ec_der(&public),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Caller {
    iss: InstallationId,
    sub: InstallationId,
    aud: String,
    request_id: RequestId,
    iat: ServerTime,
    exp: ServerTime,
    jti: Uuid,
}

impl Caller {
    fn current_at(&self, now: ServerTime) -> bool {
        self.iat <= now
            && now < self.exp
            && self
                .exp
                .unix_seconds()
                .saturating_sub(self.iat.unix_seconds())
                <= 30
            && !self.jti.is_nil()
    }
}

struct Registration {
    id: InstallationId,
    origin: String,
    key: DecodingKey,
}

pub(in crate::hosted_approval) struct Broker {
    endpoint: Url,
    signing: EncodingKey,
    public: DecodingKey,
    registered: HashMap<String, Registration>,
    requests: HashMap<RequestId, Request>,
    seen_assertions: HashSet<Uuid>,
}

struct Request {
    request: ApprovalRequest,
    evidence: Option<ProviderEvidence>,
    result: Option<String>,
}

/// Synthetic provider results after the stand-in finishes its provider ceremony.
#[derive(Clone, Copy)]
pub(in crate::hosted_approval) enum ProviderEvidence {
    Google,
    GitHub,
}

impl Broker {
    pub(in crate::hosted_approval) fn new() -> Self {
        Self::at(Url::parse(ENDPOINT).expect("poll URL"))
    }

    pub(in crate::hosted_approval) fn at(endpoint: Url) -> Self {
        let (signing, public) = keys(1);
        Self {
            endpoint,
            signing,
            public,
            registered: HashMap::new(),
            requests: HashMap::new(),
            seen_assertions: HashSet::new(),
        }
    }

    pub(in crate::hosted_approval) fn issuer(&self) -> Url {
        self.endpoint.join("/").expect("issuer URL")
    }

    pub(in crate::hosted_approval) fn workshop(&mut self, seed: u8, name: &str) -> HostedApprovals {
        let origin = format!("https://{name}.invalid");
        let installation = InstallationId::from_uuid(Uuid::from_u128(u128::from(seed)));
        let (private, key) = keys(seed);
        self.registered.insert(
            name.to_owned(),
            Registration {
                id: installation,
                origin: origin.clone(),
                key,
            },
        );
        HostedApprovals::new(
            installation,
            WorkshopOrigin::parse(&origin).expect("workshop origin"),
            InstallationKey::new(name.to_owned(), private).expect("installation key"),
            BrokerTrust::new(
                self.issuer(),
                self.endpoint.clone(),
                BTreeMap::from([(BROKER_KEY_ID.to_owned(), self.public.clone())]),
            )
            .expect("fixture trust"),
        )
    }

    pub(in crate::hosted_approval) fn register(&mut self, request: &ApprovalRequest) {
        assert!(self.registered.values().any(|registry| {
            registry.id == request.installation() && registry.origin == request.origin().as_str()
        }));
        assert!(
            self.requests
                .insert(
                    request.id(),
                    Request {
                        request: request.clone(),
                        evidence: None,
                        result: None,
                    },
                )
                .is_none()
        );
    }

    pub(in crate::hosted_approval) fn provider_return(
        &mut self,
        id: RequestId,
        evidence: ProviderEvidence,
    ) {
        self.requests
            .get_mut(&id)
            .expect("registered request")
            .evidence = Some(evidence);
    }

    pub(in crate::hosted_approval) fn confirm(
        &mut self,
        id: RequestId,
        issued: ServerTime,
    ) -> Value {
        let registered = self.requests.get(&id).expect("registered request");
        assert!(
            registered.result.is_none(),
            "only one fixture result is minted"
        );
        let request = &registered.request;
        let (subject, provider, auth_time) =
            match registered.evidence.expect("verified at provider") {
                ProviderEvidence::Google if request.origin().as_str() == "https://home.invalid" => {
                    (HOME_SUBJECT, "google", Some(time(1001)))
                }
                ProviderEvidence::Google => (CLUB_SUBJECT, "google", Some(time(1001))),
                ProviderEvidence::GitHub => (GITHUB_SUBJECT, "github", None),
            };
        let wire = serde_json::to_value(request).expect("serialize the outbound request");
        let payload = json!({
            "iss": self.issuer().as_str(),
            "aud": request.installation(),
            "sub": Uuid::from_u128(subject),
            "provider": provider,
            "request_id": id,
            "nonce": wire["nonce"],
            "origin": request.origin(),
            "purpose": request.purpose(),
            "iat": issued,
            "exp": request.expires_at(),
            "jti": Uuid::new_v4(),
            "auth_time": auth_time,
        });
        let signed = self.sign(&payload);
        self.requests
            .get_mut(&id)
            .expect("registered request")
            .result = Some(signed);
        payload
    }

    pub(in crate::hosted_approval) fn sign(&self, payload: &Value) -> String {
        sign_with(
            payload,
            "prism3d-approval-result+jwt",
            BROKER_KEY_ID,
            &self.signing,
        )
    }

    pub(super) fn wrong_key(&self, payload: &Value) -> String {
        sign_with(
            payload,
            "prism3d-approval-result+jwt",
            BROKER_KEY_ID,
            &keys(8).0,
        )
    }

    pub(super) fn unknown_key(&self, payload: &Value) -> String {
        sign_with(
            payload,
            "prism3d-approval-result+jwt",
            "new-key",
            &self.signing,
        )
    }

    pub(super) fn wrong_type(&self, payload: &Value) -> String {
        sign_with(
            payload,
            "prism3d-installation-poll+jwt",
            BROKER_KEY_ID,
            &self.signing,
        )
    }

    pub(super) fn poll(&mut self, endpoint: Url, jwt: &str, now: ServerTime) -> PollReply {
        let Some(caller) = self.verify_poll(endpoint, jwt, now) else {
            return PollReply::Denied;
        };
        if !self.seen_assertions.insert(caller.jti) {
            return PollReply::Denied;
        }
        let Some(found) = self.requests.get(&caller.request_id) else {
            return PollReply::Denied;
        };
        if found.request.installation() != caller.iss || found.request.expires_at() <= now {
            return PollReply::Denied;
        }
        found
            .result
            .clone()
            .map_or(PollReply::Pending, PollReply::Approved)
    }

    fn verify_poll(&self, endpoint: Url, token: &str, now: ServerTime) -> Option<Caller> {
        let header = jsonwebtoken::decode_header(token).ok()?;
        if endpoint != self.endpoint
            || header.typ.as_deref() != Some("prism3d-installation-poll+jwt")
        {
            return None;
        }
        let registration = self.registered.get(header.kid.as_deref()?)?;
        let mut validation = Validation::new(Algorithm::ES256);
        validation.set_audience(&[self.endpoint.as_str()]);
        validation.set_issuer(&[registration.id]);
        validation.sub = Some(registration.id.to_string());
        validation.validate_exp = false;
        let caller: Caller = jsonwebtoken::decode(token, &registration.key, &validation)
            .ok()?
            .claims;
        (caller.iss == registration.id
            && caller.sub == registration.id
            && caller.aud == self.endpoint.as_str()
            && caller.current_at(now))
        .then_some(caller)
    }
}

/// Sign a well-formed Club poll naming another installation's request.
pub(super) fn club_poll_for(id: RequestId) -> String {
    let installation = Uuid::from_u128(3);
    let claims = json!({
        "iss": installation,
        "sub": installation,
        "aud": ENDPOINT,
        "request_id": id,
        "iat": 1003,
        "exp": 1033,
        "jti": Uuid::from_u128(20),
    });
    sign_with(&claims, "prism3d-installation-poll+jwt", "club", &keys(3).0)
}

fn sign_with(payload: &Value, kind: &str, key_id: &str, key: &EncodingKey) -> String {
    let mut header = Header::new(Algorithm::ES256);
    header.typ = Some(kind.to_owned());
    header.kid = Some(key_id.to_owned());
    jsonwebtoken::encode(&header, payload, key).expect("sign fixture assertion")
}
