//! Publish once at the configured origin. Only the validated single topic can
//! become a path segment, and only for native file upload.

use reqwest::{Client, StatusCode, Url, redirect, retry};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Receipt, SettingsKey, attachment::Upload};

// ntfy's JSON response includes the message. Leave room for JSON escaping.
const MAX_REPLY: usize = 32 * 1024;
const DEFAULT_SERVER: &str = "https://ntfy.sh";
const FILENAME: &str = "attachment.jpg";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ntfy {
    server: Option<String>,
    topic: String,
    token: Option<String>,
}

impl std::fmt::Debug for Ntfy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Ntfy(..)")
    }
}

fn context(id: Uuid) -> String {
    format!("prism3d.notifications.ntfy.v1:{id}")
}

impl Ntfy {
    pub fn seal(&self, id: Uuid, key: &SettingsKey) -> Option<Vec<u8>> {
        self.endpoint()?;
        let bytes = serde_json::to_vec(self).expect("ntfy settings contain only strings");
        key.seal_bytes(context(id).as_bytes(), &bytes)
    }

    pub fn open(id: Uuid, key: &SettingsKey, sealed: &[u8]) -> Option<Self> {
        let bytes = key.open_bytes(context(id).as_bytes(), sealed)?;
        serde_json::from_slice(&bytes).ok()
    }

    fn endpoint(&self) -> Option<Url> {
        let raw = self.server.as_deref().unwrap_or(DEFAULT_SERVER);
        let url = Url::parse(raw).ok()?;
        let token_ok = self
            .token
            .as_ref()
            .is_none_or(|token| !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic()));
        (valid_origin(raw, &url) && self.single_topic() && token_ok).then_some(url)
    }

    pub(super) fn accepts_photo(&self) -> bool {
        self.endpoint().is_some_and(|url| supports_upload(&url))
    }

    fn single_topic(&self) -> bool {
        // ntfy topic grammar; reserve its non-topic endpoints.
        let topic = &self.topic;
        (1..=64).contains(&topic.len())
            && topic
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            && !matches!(
                topic.as_str(),
                "app"
                    | "file"
                    | "docs"
                    | "static"
                    | "auth"
                    | "settings"
                    | "signup"
                    | "login"
                    | "account"
                    | "pricing"
                    | "emojis"
                    | "v1"
            )
    }

    pub async fn send(&self, message: &str, upload: Option<Upload>) -> Receipt {
        let Some(url) = self.endpoint() else {
            return Receipt::Failed;
        };
        let Ok(client) = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .timeout(super::DEADLINE)
            .build()
        else {
            return Receipt::Failed;
        };
        let (mut request, uploaded) = match upload.filter(|_| supports_upload(&url)) {
            Some(upload) => {
                let size = upload.jpeg.len();
                let mut url = url;
                url.set_path(&self.topic);
                let request = client
                    .put(url)
                    .header("Content-Type", "image/jpeg")
                    .header("X-Filename", FILENAME)
                    .header("X-Message", upload.message)
                    .body(upload.jpeg);
                (request, Some(size))
            }
            None => {
                let payload = serde_json::json!({"topic":self.topic,"message":message});
                (
                    client
                        .post(url)
                        .header("Content-Type", "application/json")
                        .body(payload.to_string()),
                    None,
                )
            }
        };
        if let Some(token) = &self.token {
            request = request.bearer_auth(token);
        }
        match request.send().await {
            Err(error) if error.is_connect() || error.is_builder() => Receipt::Failed,
            Err(_) => Receipt::Uncertain,
            Ok(reply) => self.acknowledgement(reply, uploaded).await,
        }
    }

    async fn acknowledgement(
        &self,
        mut reply: reqwest::Response,
        uploaded: Option<usize>,
    ) -> Receipt {
        match reply.status() {
            StatusCode::UNAUTHORIZED
            | StatusCode::FORBIDDEN
            | StatusCode::BAD_REQUEST
            | StatusCode::TOO_MANY_REQUESTS => {
                return Receipt::Failed;
            }
            StatusCode::OK => (),
            _ => return Receipt::Uncertain,
        }
        let mut body = Vec::new();
        loop {
            match reply.chunk().await {
                Ok(Some(bytes)) if bytes.len() <= MAX_REPLY - body.len() => {
                    body.extend_from_slice(&bytes)
                }
                Ok(None) => break,
                _ => return Receipt::Uncertain,
            }
        }
        #[derive(Deserialize)]
        struct Ack {
            id: String,
            event: String,
            topic: String,
        }
        let Ok(ack) = serde_json::from_slice::<Ack>(&body) else {
            return Receipt::Uncertain;
        };
        if ack.id.is_empty()
            || ack.event != "message"
            || ack.topic != self.topic
            || uploaded.is_some_and(|size| !confirmed_upload(&body, size))
        {
            return Receipt::Uncertain;
        }
        Receipt::Delivered
    }
}

fn confirmed_upload(body: &[u8], size: usize) -> bool {
    #[derive(Deserialize)]
    struct Attachment {
        name: String,
        size: usize,
        expires: u64,
    }
    #[derive(Deserialize)]
    struct UploadAck {
        attachment: Attachment,
    }
    serde_json::from_slice::<UploadAck>(body).is_ok_and(|ack| {
        ack.attachment.name == FILENAME && ack.attachment.size == size && ack.attachment.expires > 0
    })
}

fn supports_upload(url: &Url) -> bool {
    #[cfg(test)]
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        return true;
    }
    // Self-hosted attachment storage, sizes and expiry are operator settings.
    // No provider probe (or attempted publish) can grant this capability.
    url.as_str().strip_suffix('/') == Some(DEFAULT_SERVER)
}

fn valid_origin(raw: &str, url: &Url) -> bool {
    // Check the original authority, not only the normalized URL: `/topic/..`
    // becomes `/`, and even empty userinfo can disappear during parsing.
    let Some((scheme, authority)) = raw.split_once("://") else {
        return false;
    };
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    if !scheme.eq_ignore_ascii_case(url.scheme())
        || !url.has_host()
        || authority.contains(['@', '\\', '/', '?', '#'])
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    #[cfg(any(test, feature = "notification-fixture"))]
    if fixture_origin(url) {
        return true;
    }
    url.scheme() == "https"
}

#[cfg(any(test, feature = "notification-fixture"))]
fn fixture_origin(url: &Url) -> bool {
    url.scheme() == "http"
        && (url.host_str() == Some("127.0.0.1")
            || (cfg!(test) && url.host_str() == Some("localhost")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> Ntfy {
        Ntfy {
            server: None,
            topic: "test-topic_1".into(),
            token: Some("fixture-token".into()),
        }
    }

    #[test]
    fn default_origin_and_single_topic_do_not_expose_private_settings() {
        let target = draft();
        assert_eq!(target.endpoint().unwrap().as_str(), "https://ntfy.sh/");
        assert_eq!(format!("{target:?}"), "Ntfy(..)");
        let key = SettingsKey::from_hex(&"01".repeat(32)).unwrap();
        let sealed = target.seal(Uuid::nil(), &key).unwrap();
        assert!(Ntfy::open(Uuid::new_v4(), &key, &sealed).is_none());
    }

    #[test]
    fn only_the_documented_hosted_origin_has_upload_capability() {
        assert!(supports_upload(&draft().endpoint().unwrap()));
        for server in [
            "https://ntfy.sh:8443",
            "https://ntfy.sh.example.test",
            "https://ntfy.example.test",
        ] {
            let target = Ntfy {
                server: Some(server.into()),
                ..draft()
            };
            assert!(!supports_upload(&target.endpoint().unwrap()));
        }
    }

    #[test]
    fn rejects_non_origins_and_ambiguous_or_reserved_topics() {
        for server in [
            "not a URL",
            "http://example.test",
            "https://user@example.test",
            "https://:p@example.test",
            "https://example.test/path",
            "https://example.test?x",
            "https://example.test#frag",
            "https://example.test\\",
            "https://example.test\n",
            "https://example.test/path/..",
            "https:example.test",
            "https:example.test?redirect=https://other.test",
        ] {
            let target = Ntfy {
                server: Some(server.into()),
                ..draft()
            };
            assert_eq!(target.endpoint(), None, "{server}");
        }
        for topic in ["", "a,b", "x/../y", "%2F", "docs", "file", &"a".repeat(65)] {
            let target = Ntfy {
                topic: topic.into(),
                ..draft()
            };
            assert_eq!(target.endpoint(), None, "{topic}");
        }
    }

    #[tokio::test]
    async fn refuses_invalid_targets_and_distinguishes_connection_failure_from_lost_reply() {
        let mut target = draft();
        target.server = Some("http://example.invalid".into());
        assert_eq!(target.send("test", None).await, Receipt::Failed);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        target.server = Some(format!("http://{}", listener.local_addr().unwrap()));
        let (result, ()) = tokio::join!(target.send("test", None), async {
            let (socket, _) = listener.accept().await.unwrap();
            socket.readable().await.unwrap();
            drop(socket);
        });
        assert_eq!(result, Receipt::Uncertain);
        drop(listener);
        assert_eq!(target.send("test", None).await, Receipt::Failed);
    }
}
