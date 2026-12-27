//! Notification-only WebSocket operations. No caller-defined domain, target,
//! service data, or generic service-call API.

use serde_json::{Value, json};
use tokio::time::timeout;

use super::{DEADLINE, Error, Socket, send, successful_reply};

/// A validated `notify.*` service or the built-in persistent notification.
#[derive(Debug, Default)]
pub struct Notification(Option<String>);

impl Notification {
    /// Use `persistent_notification.create` when no service was configured.
    #[must_use]
    pub fn parse(service: Option<&str>) -> Option<Self> {
        match service {
            None | Some("persistent_notification.create") => Some(Self::default()),
            Some(service) => {
                let name = service.strip_prefix("notify.")?;
                let valid = (1..=255).contains(&name.len())
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
                valid.then(|| Self(Some(name.to_owned())))
            }
        }
    }

    /// Send once on a fresh authenticated connection.
    ///
    /// # Errors
    /// Any error after dispatch may represent a lost acknowledgement.
    pub async fn send(&self, mut socket: Socket, message: &str) -> Result<(), Error> {
        let (domain, service) = match self.0.as_deref() {
            Some(name) => ("notify", name),
            None => ("persistent_notification", "create"),
        };
        let request = json!({
            "id":1, "type":"call_service", "domain":domain, "service":service,
            "service_data":{"message":message}
        });
        timeout(DEADLINE, async {
            send(&mut socket, request).await?;
            successful_reply::<Value>(&mut socket, 1).await.map(drop)
        })
        .await
        .or(Err(Error::Unreachable))?
    }
}
