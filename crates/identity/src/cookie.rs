//! Each host validates its own deployment key before accepting requests.

mod return_path;

pub use return_path::safe_next;

use aes_gcm::Aes256Gcm;
use aes_gcm::KeyInit;
use aes_gcm::aead::Aead;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde::Serialize;
use uuid::Uuid;

use crate::browser_sessions::{Mode, Record, Window};

pub(crate) const LOGIN_SECONDS: u64 = 5 * 60;
pub(crate) const DIRECT_PROOF_LIFETIME: Duration = Duration::minutes(5);

pub type SessionKey = [u8; 32];

/// Configured deployments may supply more than 32 bytes. The first 32 bytes
/// seal the pending sign-in ceremonies and identify the local session scope.
pub fn decode_key(value: &str) -> Option<SessionKey> {
    let bytes = STANDARD.decode(value.trim()).ok()?;
    bytes.get(..32)?.try_into().ok()
}

/// Local authority evidence read from the Host, never a cookie payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub way: Way,
    pub profile_id: Uuid,
    pub version: i64,
    pub exp: u64,
    pub(crate) id: Uuid,
    pub(crate) installation_id: Uuid,
    pub(crate) window: Window,
    direct_proof_at: Option<DateTime<Utc>>,
}

impl Session {
    pub(crate) fn from_record(installation_id: Uuid, record: Record) -> Self {
        let window = record.window();
        Self {
            way: record.way,
            profile_id: record.profile_id,
            version: record.access_version,
            exp: u64::try_from(window.deadline().timestamp()).unwrap_or_default(),
            id: record.id,
            installation_id,
            window,
            direct_proof_at: record.direct_proof_at,
        }
    }

    pub fn expired(&self) -> bool {
        self.window.deadline() <= Utc::now()
    }

    pub fn recent(&self) -> bool {
        let now = Utc::now();
        self.direct_proof_deadline(now).is_some()
    }

    pub(crate) fn personal(&self) -> bool {
        self.window.mode == Mode::Personal
    }

    pub(crate) fn direct_proof_deadline(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let proof = self.direct_proof_at?;
        let expires = std::cmp::min(proof + DIRECT_PROOF_LIFETIME, self.window.deadline());
        (self.personal() && proof <= now && now < expires).then_some(expires)
    }
}

/// How a session signed in. It lasts while that way in does: the passkey is still on the profile,
/// or the provider is still enabled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Way {
    Passkey(Uuid),
    Linked { provider: Uuid, link: Uuid },
    Hosted { registration: Uuid, link: Uuid },
}

/// A code someone entered to make their profile, and the name they chose.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Join {
    pub code: Uuid,
    pub name: String,
    /// Captured before redirect. A competing setup must not turn this into
    /// an ordinary sign-in for an account that has since been linked.
    pub setup: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LoginState {
    pub provider_id: Uuid,
    pub verifier: String,
    pub nonce: String,
    pub next: String,
    pub bind: String,
    pub join: Option<Join>,
    exp: u64,
}

impl LoginState {
    /// A login that ends five minutes from now.
    pub fn new(
        provider_id: Uuid,
        verifier: &str,
        nonce: &str,
        next: &str,
        bind: &str,
        join: Option<Join>,
    ) -> Self {
        LoginState {
            provider_id,
            verifier: verifier.to_string(),
            nonce: nonce.to_string(),
            next: next.to_string(),
            bind: bind.to_string(),
            join,
            exp: now() + LOGIN_SECONDS,
        }
    }
}

pub fn login_state(key: &SessionKey, state: &LoginState) -> String {
    seal(key, state)
}

pub fn open_login_state(key: &SessionKey, value: &str) -> Option<LoginState> {
    let state: LoginState = open(key, value)?;
    if state.exp <= now() {
        return None;
    }
    Some(state)
}

#[derive(Serialize, Deserialize)]
struct Brief<T> {
    value: T,
    exp: u64,
}

/// Seals `value` for five minutes, such as a passkey ceremony between its two requests.
pub fn seal_brief<T: Serialize>(key: &SessionKey, value: T) -> String {
    seal(
        key,
        &Brief {
            value,
            exp: now() + LOGIN_SECONDS,
        },
    )
}

pub fn open_brief<T: for<'a> Deserialize<'a>>(key: &SessionKey, sealed: &str) -> Option<T> {
    open_brief_with_expiry(key, sealed).map(|(value, _)| value)
}

pub(crate) fn open_brief_with_expiry<T: for<'a> Deserialize<'a>>(
    key: &SessionKey,
    sealed: &str,
) -> Option<(T, u64)> {
    let brief: Brief<T> = open(key, sealed)?;
    brief_is_live(brief.exp).then_some((brief.value, brief.exp))
}

/// Recheck the original deadline after waiting for a transaction or lock.
pub(crate) fn brief_is_live(expiry: u64) -> bool {
    now() < expiry
}

#[cfg(test)]
pub(crate) fn expire_brief(key: &SessionKey, sealed: &str) -> String {
    let mut brief: Brief<serde_json::Value> = open(key, sealed).unwrap();
    brief.exp = 0;
    seal(key, &brief)
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("operating system random");
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn code_challenge(verifier: &str) -> String {
    use sha2::Digest;
    URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()))
}

fn seal<T: Serialize>(key: &SessionKey, value: &T) -> String {
    let payload = serde_json::to_vec(value).expect("session payload");
    let cipher = Aes256Gcm::new(key.into());
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).expect("operating system random");
    let nonce = <&aes_gcm::Nonce<_>>::try_from(nonce.as_slice()).expect("12-byte nonce");
    let ciphertext = cipher.encrypt(nonce, payload.as_ref()).expect("encrypt");
    let mut packed = nonce.to_vec();
    packed.extend(ciphertext);
    URL_SAFE_NO_PAD.encode(packed)
}

fn open<T: for<'a> Deserialize<'a>>(key: &SessionKey, value: &str) -> Option<T> {
    let packed = URL_SAFE_NO_PAD.decode(value).ok()?;
    if packed.len() < 12 {
        return None;
    }
    let (nonce, ciphertext) = packed.split_at(12);
    let nonce = <&aes_gcm::Nonce<_>>::try_from(nonce).ok()?;
    let cipher = Aes256Gcm::new(key.into());
    let payload = cipher.decrypt(nonce, ciphertext).ok()?;
    serde_json::from_slice(&payload).ok()
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::LoginState;
    use super::code_challenge;
    use super::login_state;
    use super::open_login_state;
    use super::random_token;
    use super::safe_next;
    use crate::browser_sessions::Secret;
    use uuid::Uuid;

    fn new_key() -> [u8; 32] {
        let mut key = [0; 32];
        getrandom::fill(&mut key).expect("generate a disposable session key");
        key
    }

    #[test]
    fn an_old_sealed_session_is_not_a_browser_session_secret() {
        let key = new_key();
        let previous = serde_json::json!({
            "way": { "Passkey": Uuid::new_v4() },
            "profile_id": Uuid::new_v4(),
            "version": 8,
            "exp": super::now() + 300,
        });
        assert!(Secret::from_cookie(&super::seal(&key, &previous)).is_none());
    }

    #[test]
    fn a_host_key_needs_at_least_32_bytes_and_uses_only_the_first_32() {
        use super::{STANDARD, decode_key};
        use base64::Engine;

        let key = new_key();
        let mut long = key.to_vec();
        long.push(1);
        assert!(decode_key("not base64").is_none());
        assert!(decode_key(&STANDARD.encode(&key[..31])).is_none());
        assert_eq!(decode_key(&STANDARD.encode(key)), Some(key));
        assert_eq!(
            decode_key(&format!("{}\n", STANDARD.encode(long))),
            Some(key)
        );
    }

    #[test]
    fn sealing_the_same_payload_twice_uses_fresh_nonces() {
        use super::URL_SAFE_NO_PAD;
        use base64::Engine;

        let key = new_key();
        let seal = || URL_SAFE_NO_PAD.decode(super::seal(&key, &"same")).unwrap();
        assert_ne!(&seal()[..12], &seal()[..12]);
    }

    #[test]
    fn fresh_proof_requires_a_personal_session_and_recent_direct_authentication() {
        use super::{Duration, Mode, Record, Session, Utc, Way};

        let now = Utc::now();
        let session = |mode, direct_proof_at| {
            Session::from_record(
                Uuid::new_v4(),
                Record {
                    id: Uuid::new_v4(),
                    profile_id: Uuid::new_v4(),
                    access_version: 8,
                    way: Way::Passkey(Uuid::new_v4()),
                    mode,
                    absolute_deadline: now + Duration::days(14),
                    idle_deadline: None,
                    direct_proof_at,
                },
            )
        };
        assert!(session(Mode::Personal, Some(now)).recent());
        assert!(!session(Mode::Personal, Some(now - Duration::minutes(6))).recent());
        assert!(!session(Mode::Personal, Some(now + Duration::minutes(1))).recent());
        assert!(!session(Mode::Personal, None).recent());
        assert!(!session(Mode::Shared, Some(now)).recent());
    }

    #[test]
    fn login_state_round_trips_the_verifier() {
        let verifier = "pkce-verifier-not-in-the-url";
        let nonce = random_token();
        let state = LoginState::new(Uuid::nil(), verifier, &nonce, "/printers", "bind", None);
        let key = new_key();
        let sealed = login_state(&key, &state);
        assert!(!sealed.contains(verifier));
        let mut state = open_login_state(&key, &sealed).expect("state");
        assert_eq!(state.verifier, verifier);
        assert_eq!(state.next, "/printers");
        state.exp = 0;
        assert!(open_login_state(&key, &login_state(&key, &state)).is_none());
    }

    #[test]
    fn a_passkey_ceremony_only_opens_on_its_host_before_expiry() {
        let key = new_key();
        let sealed = super::seal_brief(&key, "ceremony");
        let open = |key: &super::SessionKey, value| super::open_brief::<String>(key, value);
        assert_eq!(open(&key, &sealed).as_deref(), Some("ceremony"));
        assert!(open(&new_key(), &sealed).is_none());
        let expired = serde_json::json!({ "value": "ceremony", "exp": 0 });
        let sealed = super::seal(&key, &expired);
        assert!(open(&key, &sealed).is_none());
    }

    #[test]
    fn next_url_stays_on_this_site() {
        for path in [
            "/printers",
            "/workspace/library/projects/%66?from=saved+link&view=files%23notes",
            "/?search=%E2%98%83%20and%20%C3%A9",
            "/settings?category=filament&from=stock%2Flist",
        ] {
            assert_eq!(safe_next(Some(path)), path);
        }
        for path in [
            "//evil.example",
            "https://evil.example",
            "/login/callback",
            "/%6cogin",
            "/logout",
            "/%41PI/people",
            "/overlay",
            "/\\evil.example",
            "/%2fevil.example",
            "/%252Fevil.example",
            "/%5Cevil.example",
            "/settings/%2E%2e//evil.example",
            "/printers\n",
            "/printers%0a",
            "/printers?name=%250D",
            "/printers?name=bad%5cpath",
            "/printers?name=%FF",
            "/printers#secret",
            "/settings?token=private",
        ] {
            assert_eq!(safe_next(Some(path)), "/", "{path}");
        }
        assert_eq!(safe_next(None), "/");
    }

    #[test]
    fn challenge_is_not_the_verifier() {
        let verifier = "verifier-value";
        assert_ne!(code_challenge(verifier), verifier);
    }
}
