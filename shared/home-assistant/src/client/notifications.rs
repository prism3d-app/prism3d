//! Notification-only WebSocket operations. No caller-defined domain, target,
//! service data, or generic service-call API.

use serde::Deserialize;
use serde_json::json;
use tokio::time::timeout;

use super::{DEADLINE, Error, Socket, receive, send};

/// A validated `notify.*` service or the built-in persistent notification.
#[derive(Debug, Default)]
pub struct Notification(Option<String>);

/// A correlated result from Core. Other replies do not establish delivery.
#[derive(Debug, Eq, PartialEq)]
pub enum NotificationResult {
    Accepted,
    ServiceNotFound,
}

#[derive(Deserialize)]
struct Reply {
    #[serde(rename = "type")]
    kind: String,
    id: u32,
    success: bool,
    error: Option<Refusal>,
}

#[derive(Deserialize)]
struct Refusal {
    code: String,
}

impl Reply {
    fn outcome(self) -> Result<NotificationResult, Error> {
        if self.kind != "result" || self.id != 1 {
            return Err(Error::UnexpectedReply);
        }
        match (self.success, self.error) {
            (true, None) => Ok(NotificationResult::Accepted),
            (false, Some(error)) if error.code == "service_not_found" => {
                Ok(NotificationResult::ServiceNotFound)
            }
            // A service may have acted before reporting an internal error.
            _ => Err(Error::UnexpectedReply),
        }
    }
}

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
    pub async fn send(
        &self,
        mut socket: Socket,
        message: &str,
    ) -> Result<NotificationResult, Error> {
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
            receive::<Reply>(&mut socket).await?.outcome()
        })
        .await
        .or(Err(Error::Unreachable))?
    }
}
