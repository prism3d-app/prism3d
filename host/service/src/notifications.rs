//! Shared delivery for release-registered callers. An attempt is durable before
//! contacting a provider. No retry on cancellation, crash or ambiguous failure.

mod attachment;
pub mod automation;
mod ntfy;
mod settings;
mod store;
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::Duration;

use prism3d_contracts::host::notification_attachments_v1::{Attachments, Photo};
use prism3d_contracts::host::notifications_v1::{
    Access, ActionId, Caller, Content, Destination, Error, Grant, Notifications, Operation, Receipt,
};
use prism3d_home_assistant::{
    Connect, Notification, NotificationResult, Socket, load_manual_connection,
};
use prism3d_host_db::{Pool, Transaction};
use prism3d_identity::ingress::Ingress;
use tokio::time::timeout;
use uuid::Uuid;

use crate::{SettingsKey, source_configuration};
use attachment::Upload;
use ntfy::Ntfy;
pub(super) use settings::{ingress_routes, local_routes};

// Bound a single attempt including connection setup and acknowledgement.
const DEADLINE: Duration = Duration::from_secs(10);
// Stay within ntfy's default message size; never turn text into a file upload.
const MAX_MESSAGE: usize = 4096;

/// Check the deployment key and recover all affected Host settings atomically.
///
/// # Errors
/// Returns the database error without adopting the key on failure.
pub async fn checked_settings_key(
    pool: &Pool,
    key: Option<SettingsKey>,
    replace: bool,
) -> sqlx::Result<Option<SettingsKey>> {
    prism3d_ai::key_check::checked_using(pool, key, replace, store::approve_key_change).await
}

/// Host port for one caller. The Supervisor supplies its runtime connection
/// only in the App; it is never stored in a destination.
pub struct Delivery {
    access: Access,
    sender: Sender,
}

/// One implementation of claims and wire delivery, independent of the
/// capability that admitted an attempt.
struct Sender {
    pool: Pool,
    key: Option<Arc<SettingsKey>>,
    supervisor: Option<Ingress>,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    warning_claims: Option<prism3d_storage::registry::WarningClaims>,
}

#[derive(Clone, Copy)]
struct Attempt {
    caller: Scope,
    action: ActionId,
    destination: Destination,
}

#[derive(Clone, Copy)]
enum Scope {
    Text(Caller),
    Automations,
}

impl Scope {
    const fn name(self) -> &'static str {
        match self {
            Self::Text(Caller::Machines) => "machines",
            Self::Text(Caller::Storage) => "storage",
            Self::Automations => "automations",
        }
    }
}

impl Attempt {
    fn new(caller: Caller, action: ActionId, destination: Destination) -> Self {
        Self {
            caller: Scope::Text(caller),
            action,
            destination,
        }
    }
}

fn unavailable(_error: sqlx::Error) -> Error {
    tracing::error!("could not verify notification state");
    Error::Unavailable
}

fn message(caller: Caller, content: Content<'_>) -> Result<&str, Error> {
    match (caller, content) {
        (Caller::Machines, Content::Printer(text)) => {
            if text.trim().is_empty() || text.len() > MAX_MESSAGE || text.contains('\0') {
                return Err(Error::Invalid);
            }
            Ok(text)
        }
        (Caller::Storage, Content::LowSpace) => {
            Ok("Prism3D: Storage space is low. Check Storage settings.")
        }
        (Caller::Storage, Content::StorageUnavailable) => {
            Ok("Prism3D: A Storage destination is unavailable. Check Storage settings.")
        }
        (Caller::Storage, Content::Printer(_))
        | (Caller::Machines, Content::LowSpace | Content::StorageUnavailable) => {
            Err(Error::Forbidden)
        }
    }
}

impl Delivery {
    /// Bind to the migrated Host owner and one release-provided verifier.
    #[must_use]
    pub fn new(
        pool: Pool,
        access: Access,
        key: Option<Arc<SettingsKey>>,
        supervisor: Option<Ingress>,
    ) -> Self {
        Self {
            access,
            sender: Sender::new(pool, key, supervisor),
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(crate) fn for_warnings(mut self, claims: prism3d_storage::registry::WarningClaims) -> Self {
        self.sender.warning_claims = Some(claims);
        self
    }
}

impl Sender {
    fn new(pool: Pool, key: Option<Arc<SettingsKey>>, supervisor: Option<Ingress>) -> Self {
        Self {
            pool,
            key,
            supervisor,
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            warning_claims: None,
        }
    }

    async fn commit_claim(&self, tx: Transaction<'static>, _action: ActionId) -> Result<(), Error> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(claims) = &self.warning_claims {
            // Bound the cross-owner wait while Host has a provisional write.
            const CLAIM_WAIT: Duration = Duration::from_secs(2);
            let fence = match timeout(CLAIM_WAIT, claims.hold(_action)).await {
                Ok(Ok(fence)) => fence,
                Ok(Err(prism3d_storage::registry::RegistryError::Conflict)) => {
                    return Err(Error::Changed);
                }
                _ => return Err(Error::Unavailable),
            };
            // Cancellation must not drop the Storage hold while the database
            // can still commit. Only the commit, never the send, is detached.
            return tokio::spawn(async move {
                let _fence = fence;
                tx.commit().await.map_err(unavailable)
            })
            .await
            .unwrap_or(Err(Error::Unavailable));
        }
        tx.commit().await.map_err(unavailable)
    }

    async fn attempt(
        &self,
        attempt: Attempt,
        message: &str,
        photo: Photo<'_>,
    ) -> Result<Receipt, Error> {
        if let Some(receipt) = attempt.receipt(&self.pool).await? {
            return Ok(receipt);
        }
        // Decode outside the writer. The exact revision is checked after
        // preparation, so a disable or edit during that work wins.
        let upload = Upload::prepare(message, photo).await;
        let mut tx = self.pool.begin_fence().await.map_err(unavailable)?;
        let target = store::target(&mut tx, attempt.destination).await?;
        let claimed = attempt.claim(&mut tx).await?;
        if !claimed {
            tx.rollback().await.map_err(unavailable)?;
            return attempt.receipt(&self.pool).await?.ok_or(Error::Unavailable);
        }
        // This commit orders dispatch against edits. Never keep SQLite's
        // writer (or a Postgres row lock) while awaiting the remote reply.
        self.commit_claim(tx, attempt.action).await?;
        let result = timeout(
            DEADLINE,
            self.send(attempt.destination, target, message, upload),
        )
        .await
        .unwrap_or(Receipt::Uncertain);
        Ok(attempt.finish(&self.pool, result).await)
    }

    async fn send(
        &self,
        destination: Destination,
        target: store::Target,
        message: &str,
        upload: Option<Upload>,
    ) -> Receipt {
        if let Some(sealed) = target.sealed_ntfy {
            let Some(ntfy) = self
                .key
                .as_ref()
                .and_then(|key| Ntfy::open(destination.id.into(), key, &sealed))
            else {
                return Receipt::Failed;
            };
            return ntfy.send(message, upload).await;
        }
        let (Some(revision), Some(notification)) = (
            target.source_revision,
            Notification::parse(target.notify_service.as_deref()),
        ) else {
            return Receipt::Failed;
        };
        let Ok(socket) = self.authenticate(revision).await else {
            return Receipt::Failed;
        };
        // A slow handshake may have crossed removal or credential rotation.
        // Authorize only the original socket, never reload and retarget it.
        if self.recheck(destination, revision).await.is_err() {
            return Receipt::Failed;
        }
        match notification.send(socket, message).await {
            Ok(NotificationResult::Accepted) => Receipt::Delivered,
            Ok(NotificationResult::ServiceNotFound) => Receipt::Failed,
            Err(_) => Receipt::Uncertain,
        }
    }

    async fn authenticate(&self, revision: Uuid) -> Result<Socket, Error> {
        if let Some(ingress) = &self.supervisor {
            return ingress
                .core_socket()
                .await
                .map_err(|_status| Error::Unavailable);
        }
        let saved = load_manual_connection(&self.pool)
            .await
            .map_err(unavailable)?
            .filter(|connection| connection.revision == revision)
            .ok_or(Error::Changed)?;
        saved
            .credentials
            .socket()
            .await
            .map_err(|_provider| Error::Unavailable)
    }

    async fn recheck(&self, destination: Destination, revision: Uuid) -> Result<(), Error> {
        let mut tx = self.pool.begin_fence().await.map_err(unavailable)?;
        if source_revision(&mut tx).await.map_err(unavailable)? != Some(revision) {
            return Err(Error::Changed);
        }
        store::target(&mut tx, destination).await?;
        tx.commit().await.map_err(unavailable)
    }
}

async fn source_revision(tx: &mut Transaction<'_>) -> sqlx::Result<Option<Uuid>> {
    Ok(source_configuration::read_held(tx)
        .await?
        .map(|source| source.revision.into()))
}

impl Notifications for Delivery {
    fn destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>> {
        Box::pin(async move {
            self.access.authorize(grant)?;
            let rows = store::enabled(&self.sender.pool)
                .await
                .map_err(unavailable)?;
            Ok(rows
                .into_iter()
                .map(|(id, revision)| Destination {
                    id: id.into(),
                    revision: revision.into(),
                })
                .collect())
        })
    }

    fn deliver<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        content: Content<'a>,
    ) -> Operation<'a, Receipt> {
        Box::pin(async move {
            let caller = self.access.authorize(grant)?;
            let attempt = Attempt::new(caller, action, destination);
            self.sender
                .attempt(attempt, message(caller, content)?, Photo::Off)
                .await
        })
    }

    fn receipt<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'a, Option<Receipt>> {
        Box::pin(async move {
            let caller = self.access.authorize(grant)?;
            Attempt::new(caller, action, destination)
                .receipt(&self.sender.pool)
                .await
        })
    }
}

impl Attachments for Delivery {
    fn photo_destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>> {
        Box::pin(async move {
            if self.access.authorize(grant)? != Caller::Machines {
                return Err(Error::Forbidden);
            }
            let Some(key) = self.sender.key.as_deref() else {
                return Ok(Vec::new());
            };
            let rows = store::enabled_ntfy(&self.sender.pool)
                .await
                .map_err(unavailable)?;
            Ok(rows
                .into_iter()
                .filter(|(id, _, sealed)| {
                    Ntfy::open(*id, key, sealed).is_some_and(|ntfy| ntfy.accepts_photo())
                })
                .map(|(id, revision, _)| Destination {
                    id: id.into(),
                    revision: revision.into(),
                })
                .collect())
        })
    }

    fn deliver_with_photo<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        text: &'a str,
        photo: Photo<'a>,
    ) -> Operation<'a, Receipt> {
        Box::pin(async move {
            let caller = self.access.authorize(grant)?;
            if caller != Caller::Machines {
                return Err(Error::Forbidden);
            }
            let attempt = Attempt::new(caller, action, destination);
            self.sender
                .attempt(attempt, message(caller, Content::Printer(text))?, photo)
                .await
        })
    }
}
