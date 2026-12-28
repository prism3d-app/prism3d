//! Recovery of recorded dryer sessions. Nothing here consumes measurements.

mod maintenance;
mod store;

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, Weak},
};

use prism3d_contracts::{
    automations_v1::{Place, Revision, Rule, RuleId, Status, Trigger},
    filament::completions_v1::{
        Completion, Completions, Cursor, Error, Grant, Interactive, Read, Replay, Verifier, dryer,
    },
    host::automation_access_v1::{AdminHold, RunHold},
};
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

use crate::{Database, Failure};

/// Bind the registered Automations adapter to this Filament database.
pub struct Feed {
    pool: Option<Database>,
    verifier: Verifier,
}

impl Feed {
    /// Mount under deployment exclusion. After a divergent restore, first
    /// rotate inventory history with [`crate::inventory::fence_divergent_restore`].
    #[must_use]
    pub fn new(pool: Database, verifier: Verifier) -> Self {
        Self {
            pool: Some(pool),
            verifier,
        }
    }

    /// Keep Filament's grant and shared-reference checks during an
    /// inventory outage, without a replay or maintenance connection.
    #[must_use]
    pub fn references_only(verifier: Verifier) -> Self {
        Self {
            pool: None,
            verifier,
        }
    }
}

// One Filament process owns all dryer writes. A place's identity and kind
// never change; only removal and discarding a detection can invalidate a
// pending read. Keep no SQL transaction across notification delivery.
fn fence(place: Uuid) -> Arc<RwLock<()>> {
    static ACTIVE: LazyLock<Mutex<HashMap<Uuid, Weak<RwLock<()>>>>> = LazyLock::new(Mutex::default);
    let mut active = ACTIVE
        .lock()
        .expect("no I/O during place lock registration");
    if let Some(lock) = active.get(&place).and_then(Weak::upgrade) {
        return lock;
    }
    active.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(RwLock::new(()));
    active.insert(place, Arc::downgrade(&lock));
    lock
}

// Both deletion paths already hold a writer. Never wait under it.
pub(crate) fn removing(place: Uuid) -> Result<OwnedRwLockWriteGuard<()>, Failure> {
    fence(place).try_write_owned().or(Err(Failure::Conflict(
        "This dryer is in use. Try again after the current rule check.".into(),
    )))
}

struct Request(Option<Database>);

impl Completions for Feed {
    fn admin(&self, grant: &Grant, hold: &AdminHold) -> Result<Box<dyn Interactive>, Error> {
        self.verifier.authorize(grant)?;
        if hold.profile().0.is_nil() {
            return Err(Error::Forbidden);
        }
        Ok(Box::new(Request(self.pool.clone())))
    }

    fn execution<'a>(&'a self, grant: &'a Grant, hold: &'a RunHold) -> Read<'a, Box<dyn Replay>> {
        Box::pin(async move {
            self.verifier.authorize(grant)?;
            if hold.profile().0.is_nil() {
                return Err(Error::Forbidden);
            }
            open(self.pool.as_ref(), hold.status()).await
        })
    }
}

impl Interactive for Request {
    fn visible(&self, rule: Rule) -> Result<(), Error> {
        // Workshop Admins can inspect historical references even after removal.
        // Only open() needs a live dryer, so disabling remains possible.
        if let Trigger::DryingCompleted { place } = rule.trigger
            && !place.0.is_nil()
        {
            return Ok(());
        }
        Err(Error::Forbidden)
    }

    fn open(&self, status: Status) -> Read<'_, Box<dyn Replay>> {
        Box::pin(open(self.0.as_ref(), status))
    }
}

#[derive(Clone, Copy)]
struct Scope {
    place: Place,
    rule: RuleId,
    revision: Revision,
}

struct Lease {
    pool: Database,
    scope: Scope,
    tail: Cursor,
    _guard: OwnedRwLockReadGuard<()>,
}

async fn open(pool: Option<&Database>, status: Status) -> Result<Box<dyn Replay>, Error> {
    let scope = Scope {
        place: dryer(status)?,
        rule: status.id,
        revision: status.revision,
    };
    let pool = pool.ok_or(Error::Unavailable)?;
    let guard = fence(scope.place.0).read_owned().await;
    let tail = store::tail(pool, scope).await?;
    Ok(Box::new(Lease {
        pool: pool.clone(),
        scope,
        tail,
        _guard: guard,
    }))
}

impl Replay for Lease {
    fn tail(&self) -> Cursor {
        self.tail
    }

    fn next(&self, after: Cursor) -> Read<'_, Option<Completion>> {
        Box::pin(store::next(&self.pool, self.scope, self.tail, after))
    }
}
