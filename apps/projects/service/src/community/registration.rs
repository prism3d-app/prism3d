use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use super::{CALLBACK, SERVICE, Vault, myminifactory};

pub(crate) struct Registration {
    pub(super) client: myminifactory::Client,
    pub(super) vault: Vault,
    pub(super) origin: String,
    pub(super) client_id: String,
}

impl Registration {
    pub(crate) fn configure(
        client_id: String,
        secret: String,
        origin: &str,
        vault: Vault,
        search: Option<&Vault>,
    ) -> Option<Self> {
        if !valid(&client_id, 256)
            || client_id.contains(':')
            || !valid(&secret, 4096)
            || search.is_some_and(|key| key.0 == vault.0)
        {
            return None;
        }
        let origin = public_origin(origin)?;
        let client =
            myminifactory::Client::new(client_id.clone(), secret, format!("{origin}{CALLBACK}"))
                .ok()?;
        Some(Self {
            client,
            vault,
            origin,
            client_id,
        })
    }

    pub(super) fn purpose(&self, revision: Uuid) -> String {
        format!("community:{SERVICE}:{}:{revision}", self.client_id)
    }

    pub(super) fn state_hash(&self, state: &str) -> [u8; 32] {
        Sha256::digest(format!(
            "{SERVICE}\0{}\0{}\0{state}",
            self.client_id, self.origin
        ))
        .into()
    }
}

fn valid(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.bytes().all(|b| b.is_ascii_graphic())
}

fn public_origin(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    let origin = url.origin().ascii_serialization();
    match (url.scheme(), url.host_str()) {
        ("http", Some("localhost")) | ("https", Some(_)) => {}
        _ => return None,
    }
    (raw.trim_end_matches('/') == origin && origin.len() <= 1024).then_some(origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_requires_a_bare_https_origin_except_for_localhost() {
        assert_eq!(
            public_origin("http://localhost:8080/").as_deref(),
            Some("http://localhost:8080")
        );
        for invalid in [
            "http://workshop.example",
            "https://user@workshop.example",
            "https://workshop.example/path",
            "https://workshop.example/?query",
            "https://workshop.example/#fragment",
            "not a url",
        ] {
            assert!(public_origin(invalid).is_none());
        }
    }

    #[test]
    fn a_partial_registration_or_reused_search_key_cannot_enable_consent() {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).unwrap();
        let registration = |id: &str, secret: &str, search| {
            Registration::configure(
                id.into(),
                secret.into(),
                "https://workshop.example",
                Vault(bytes),
                search,
            )
        };
        let search = Vault(bytes);
        assert!(registration("app", "fixture", Some(&search)).is_none());
        assert!(registration("app:another", "fixture", None).is_none());
        assert!(registration("app", "", None).is_none());
    }
}
