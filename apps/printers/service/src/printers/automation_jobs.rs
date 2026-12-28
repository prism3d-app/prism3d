//! A terminal job lease protects one saved connection, not the printer's
//! session, graphs or controls. Only rebind and removal take the writer.

mod store;
#[cfg(test)]
mod tests;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

use prism3d_contracts::{
    automations_v1::{Machine, Mode, Rule, Status, Trigger},
    host::automation_access_v1::{AdminHold, Profile, RunHold},
    machines::automation_jobs_v1::{
        Administration, Cursor, Feed, Grant, History, Jobs, Read, ReadError, Terminal, VERSION,
        Verifier,
    },
    recovery_v1::RecoveryWindow,
};
use tokio::sync::{OwnedMutexGuard, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock, watch};
use uuid::Uuid;

use super::Sessions;
use crate::database::Pool;

#[derive(Clone)]
pub(super) struct Bindings {
    locks: Arc<Mutex<HashMap<Uuid, Weak<RwLock<()>>>>>,
    pub(super) wakes: watch::Sender<()>,
}

impl Default for Bindings {
    fn default() -> Self {
        Self {
            locks: Arc::default(),
            wakes: watch::channel(()).0,
        }
    }
}

impl Bindings {
    fn lock(&self, machine: Uuid) -> Arc<RwLock<()>> {
        let mut locks = self.locks.lock().expect("job binding registry");
        if let Some(lock) = locks.get(&machine).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::default();
        locks.insert(machine, Arc::downgrade(&lock));
        lock
    }
}

impl Sessions {
    // Routes admit Admin before queuing and recheck at the mutation. Never
    // wait for a notification with a history, fleet, Host or SQL lock held.
    pub(super) async fn rebinding(
        &self,
        id: Uuid,
    ) -> (OwnedRwLockWriteGuard<()>, OwnedMutexGuard<()>) {
        let jobs = self.job_feeds.lock(id).write_owned().await;
        (jobs, self.history_fence(id).await)
    }
}

/// The release wires this port to the *same* session registry as the routes.
pub struct AutomationJobs {
    verifier: Verifier,
    owner: Option<Owner>,
}

#[derive(Clone)]
struct Owner {
    pool: Pool,
    sessions: Sessions,
    verified: History,
    // The index currently retains the whole journal. Any future pruning
    // must respect the registered minimum, not event timestamps.
    _minimum: RecoveryWindow,
}

impl AutomationJobs {
    /// Supply the independently approved recorded-print stream lineage
    /// under deployment exclusion. Each job feed has a distinct source.
    pub fn new(
        pool: Pool,
        sessions: &Sessions,
        verifier: Verifier,
        verified: History,
        minimum: RecoveryWindow,
    ) -> Self {
        Self {
            verifier,
            owner: Some(Owner {
                pool,
                sessions: sessions.clone(),
                verified,
                _minimum: minimum,
            }),
        }
    }

    /// Keep the Machines audience and shared-reference policy during an
    /// outage. No printer presence, observer or feed can be inferred.
    #[must_use]
    pub fn references_only(verifier: Verifier) -> Self {
        Self {
            verifier,
            owner: None,
        }
    }

    /// Subscribe at the trusted release before starting recovery. This
    /// coalescing signal names no machine, rule, job or outcome.
    /// # Errors
    /// Refuse any other registration or an unavailable journal.
    pub fn subscribe(&self, grant: &Grant) -> Result<watch::Receiver<()>, ReadError> {
        self.verifier.authorize(grant)?;
        let owner = self.owner.as_ref().ok_or(ReadError::Unavailable)?;
        Ok(owner.sessions.job_feeds.wakes.subscribe())
    }

    fn admit(&self, grant: &Grant, profile: Profile) -> Result<(), ReadError> {
        self.verifier.authorize(grant)?;
        if profile.0.is_nil() {
            return Err(ReadError::Forbidden);
        }
        Ok(())
    }
}

impl Jobs for AutomationJobs {
    fn administer(
        &self,
        grant: &Grant,
        hold: &AdminHold,
    ) -> Result<Box<dyn Administration>, ReadError> {
        self.admit(grant, hold.profile())?;
        Ok(Box::new(Request(self.owner.clone())))
    }

    fn execution<'a>(
        &'a self,
        grant: &'a Grant,
        hold: &'a RunHold,
    ) -> Read<'a, Option<Box<dyn Feed>>> {
        Box::pin(async move {
            self.admit(grant, hold.profile())?;
            open(self.owner.as_ref(), hold.status()).await
        })
    }
}

fn shared_machine(rule: Rule) -> Result<Machine, ReadError> {
    match rule.trigger {
        Trigger::Job { machine, .. } => (!machine.0.is_nil())
            .then_some(machine)
            .ok_or(ReadError::Forbidden),
        Trigger::DryingCompleted { .. } | Trigger::Reading { .. } => Err(ReadError::Forbidden),
    }
}

struct Request(Option<Owner>);

impl Administration for Request {
    fn visible(&self, rule: Rule) -> Result<(), ReadError> {
        // Admins can review every shared reference, even after removal.
        // No personal cloud account or provider data is visible here.
        shared_machine(rule).map(drop)
    }

    fn input(&self, status: Status) -> Read<'_, Option<Box<dyn Feed>>> {
        Box::pin(open(self.0.as_ref(), status))
    }
}

async fn open(owner: Option<&Owner>, status: Status) -> Result<Option<Box<dyn Feed>>, ReadError> {
    let machine = shared_machine(status.rule)?;
    if status.rule.mode != Mode::Enabled || status.id.0.is_nil() || status.revision.0.is_nil() {
        return Err(ReadError::Forbidden);
    }
    let owner = owner.ok_or(ReadError::Unavailable)?;
    // Host may already be fenced. Do not wait behind an admitted edit
    // that needs its own Host recheck. Other readers never conflict.
    let guard = owner
        .sessions
        .job_feeds
        .lock(machine.0)
        .try_read_owned()
        .map_err(|_busy| ReadError::Unavailable)?;
    let Some(binding) = super::store::job_binding(&owner.pool, machine.0)
        .await
        .map_err(store::unavailable)?
    else {
        return Ok(None);
    };
    let scope = store::Scope::new(machine, binding, status, owner.verified)?;
    scope.require_observer(&owner.sessions)?;
    let mut tx = owner.pool.read().await.map_err(store::unavailable)?;
    let window = scope.window(&mut tx).await?;
    // A broken last pointer is not a verified enablement boundary.
    if window.tail > window.floor {
        scope.terminal(&mut tx, window.tail).await?;
    }
    Ok(Some(Box::new(Lease {
        owner: owner.clone(),
        scope,
        tail: Cursor {
            version: VERSION,
            history: window.history,
            position: window.tail,
        },
        _guard: guard,
    })))
}

struct Lease {
    owner: Owner,
    scope: store::Scope,
    tail: Cursor,
    _guard: OwnedRwLockReadGuard<()>,
}

impl Feed for Lease {
    fn tail(&self) -> Cursor {
        self.tail
    }

    fn next(&self, after: Cursor) -> Read<'_, Option<Terminal>> {
        Box::pin(async move {
            self.scope.check_binding(&self.owner.pool).await?;
            self.scope.require_observer(&self.owner.sessions)?;
            let mut tx = self.owner.pool.read().await.map_err(store::unavailable)?;
            let window = self.scope.window(&mut tx).await?;
            let start = window.resume_after(Some(after))?;
            if window.tail < self.tail.position || start > self.tail.position {
                return Err(ReadError::InvalidHistory);
            }
            if start == self.tail.position {
                return Ok(None);
            }
            self.scope.terminal(&mut tx, start + 1).await.map(Some)
        })
    }
}
