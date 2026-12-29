//! A local deployment has one sign-in Host. Serialize its grant writers
//! with background work without keeping a SQL writer across delivery.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

use prism3d_host_db::query_tx;
use sea_query::{Expr, ExprTrait, LockType, Query};
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

use crate::{Host, database::lock};

/// Process-local fences for one Host, not a cache of access decisions.
#[derive(Clone, Default)]
pub struct GrantFences {
    profiles: Arc<Mutex<HashMap<Uuid, Weak<RwLock<()>>>>>,
    notification_configuration: Arc<RwLock<()>>,
}

impl GrantFences {
    /// Order local notification and source edits against Automations delivery.
    /// Writers must not wait for this gate while holding a Host SQL writer.
    #[must_use]
    pub fn notification_configuration(&self) -> Arc<RwLock<()>> {
        self.notification_configuration.clone()
    }

    /// While a test holds a reader, a second reader can only be refused
    /// when a writer has reached the queue for this exact profile.
    #[cfg(feature = "grant-fixture")]
    #[must_use]
    pub fn change_pending(&self, id: Uuid) -> bool {
        self.profile(id).try_read().is_err()
    }

    fn profile(&self, id: Uuid) -> Arc<RwLock<()>> {
        let mut entries = self
            .profiles
            .lock()
            .expect("no I/O during grant lock registration");
        if let Some(fence) = entries.get(&id).and_then(Weak::upgrade) {
            return fence;
        }
        entries.retain(|_, fence| fence.strong_count() > 0);
        let fence = Arc::new(RwLock::new(()));
        entries.insert(id, Arc::downgrade(&fence));
        fence
    }

    // Wait before reserving any SQL connection. A notification needs
    // to commit its Host receipt before the worker releases its grant.
    pub(in crate::sign_in) async fn changing(&self, id: Uuid) -> OwnedRwLockWriteGuard<()> {
        self.profile(id).write_owned().await
    }
}

/// A current local Admin grant, independent of the enabling login session.
#[must_use = "retain through the bounded background operation"]
pub struct BackgroundAdmin {
    pub version: i64,
    _fence: OwnedRwLockReadGuard<()>,
}

/// Read the committed grant after excluding grant changes for this profile.
/// The short SQL fence also orders this read after any already-dispatched
/// commit whose caller was cancelled. No connection escapes this function.
///
/// # Errors
/// Returns the database error if the active Admin grant cannot be checked.
pub async fn hold_background_admin(
    host: &Host,
    profile: Uuid,
) -> sqlx::Result<Option<BackgroundAdmin>> {
    let fence = host.grant_fences.profile(profile).read_owned().await;
    let mut tx = host.pool.begin_fence().await?;
    let mut select = Query::select()
        .column("access_version")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .and_where(Expr::col("workshop_role").eq("admin"))
        .and_where(Expr::col("suspended").not())
        .take();
    lock(&mut select, tx.engine(), LockType::Share);
    let version = query_tx!(&mut tx, select, query_scalar_with, fetch_optional)?;
    tx.commit().await?;
    Ok(version.map(|version| BackgroundAdmin {
        version,
        _fence: fence,
    }))
}
