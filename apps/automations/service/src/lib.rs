//! One owner for shared automation rules, timers and decisions.

pub mod drying;
pub mod editor;
mod evaluate;
mod input;
pub mod jobs;
pub mod ports;
pub mod readings;
mod recovery;
mod store;
mod worker;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use prism3d_contracts::{
    automations_v1::{
        Error, Evaluation, Mode, Operation, Problem, Revision, Rule, RuleId, Rules, Run, Status,
        editor::{Catalog, Reply, Request},
    },
    host::{automation_access_v1::AdminHold, identity_v1::Caller},
};
use prism3d_snapshots::{Config, owner_v2::Participant};
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::{Instant, timeout_at},
};
use uuid::Uuid;

use evaluate::State;
use ports::{Access, Admin, Admission, Custody, Inputs, Mount};
pub use recovery::ReceiptPage;
pub use store::StartError;
use store::{Journal, Row, Store};

// Bound the whole authorization/read phase, not each individual check.
const READ_LIMIT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
enum Purpose {
    Inspect,
    Edit,
}

// Preparation can time out; a dispatched commit cannot. Carry its leases
// across the deadline boundary so edits and revocations stay ordered.
struct Prepared {
    row: Row,
    _inputs: Option<Inputs>,
    _admin: Box<dyn Admin>,
    _permission: AdminHold,
    _rule: Option<OwnedMutexGuard<()>>,
    _custody: Custody,
}

/// Trusted release handle. Expose only `dyn Rules` to the API adapter.
/// Open once under deployment writer exclusion with externally verified
/// history. Never bind an unreconciled restore as an ordinary restart.
pub struct Automations {
    store: Store,
    mount: Mount,
    access: Arc<dyn Access>,
    fences: Mutex<HashMap<Uuid, Arc<Mutex<()>>>>,
    sweep: Mutex<()>,
}

impl Automations {
    /// Migrate a dedicated SQLite file before serving requests.
    /// # Errors
    /// Rejects another owner, unavailable custody or an unverified mount.
    pub async fn sqlite(
        path: &Path,
        mount: Mount,
        access: Arc<dyn Access>,
    ) -> Result<Self, StartError> {
        let _custody = Self::admit(mount, access.as_ref())?;
        let store = Store::sqlite(path, mount.history).await?;
        Ok(Self::new(store, mount, access))
    }

    /// Use a dedicated PostgreSQL database instead.
    /// # Errors
    /// Rejects invalid configuration, another owner or unverified custody.
    pub async fn postgres(
        url: &str,
        mount: Mount,
        access: Arc<dyn Access>,
    ) -> Result<Self, StartError> {
        let _custody = Self::admit(mount, access.as_ref())?;
        let store = Store::postgres(url, mount.history).await?;
        Ok(Self::new(store, mount, access))
    }

    fn admit(mount: Mount, access: &dyn Access) -> Result<Custody, StartError> {
        let hold = access.custody().map_err(StartError::Custody)?;
        if !hold.covers(mount) {
            return Err(StartError::Diverged);
        }
        Ok(hold)
    }

    fn new(store: Store, mount: Mount, access: Arc<dyn Access>) -> Self {
        Self {
            store,
            mount,
            access,
            fences: Mutex::default(),
            sweep: Mutex::default(),
        }
    }

    fn custody(&self) -> Result<Custody, Error> {
        let hold = self.access.custody()?;
        if !hold.covers(self.mount) {
            return Err(Problem::Gap.into());
        }
        Ok(hold)
    }

    fn live_custody(&self) -> Result<Custody, Error> {
        let hold = self.custody()?;
        match hold.admission {
            Admission::Live => Ok(hold),
            Admission::Recovery => Err(Problem::Gap.into()),
        }
    }

    /// Private owner image only, never a v1 installation registration.
    #[must_use]
    pub fn snapshot(&self, config: Config) -> Participant {
        self.store.snapshot(config)
    }

    // Allocate only for a persisted id. Edits and the final check/send are
    // ordered per rule, without holding a database writer during external I/O.
    async fn fence(&self, id: RuleId) -> OwnedMutexGuard<()> {
        let mut fences = self.fences.lock().await;
        // Deleted rules must not grow the registry. Keep every holder and waiter.
        fences.retain(|_, lock| Arc::strong_count(lock) > 1);
        let fence = fences.entry(id.0).or_default().clone();
        drop(fences);
        fence.lock_owned().await
    }

    async fn load(&self, id: RuleId) -> Result<Row, Error> {
        self.store
            .get(id)
            .await?
            .filter(|row| !row.deleted)
            .ok_or(Error::Conflict)
    }

    async fn admin(&self, caller: &Caller) -> Result<(AdminHold, Box<dyn Admin>), Error> {
        let (host, grant) = self.access.permissions();
        let permission = host.administer(grant, caller).await?;
        let admin = self.access.admin(&permission).await?;
        Ok((permission, admin))
    }

    fn permit(&self, purpose: Purpose) -> Result<Custody, Error> {
        match purpose {
            Purpose::Inspect => self.custody(),
            Purpose::Edit => self.live_custody(),
        }
    }

    async fn edit_fence(
        &self,
        caller: &Caller,
        id: RuleId,
        purpose: Purpose,
    ) -> Result<OwnedMutexGuard<()>, Error> {
        // Admit before looking up the rule. Never wait for the per-rule
        // fence while retaining a peer permission lock; worker order is
        // rule first, then Host and the resource owner.
        drop(self.admin(caller).await?);
        {
            let _custody = self.permit(purpose)?;
            self.load(id).await?;
        }
        Ok(self.fence(id).await)
    }

    async fn prepare(
        &self,
        caller: &Caller,
        id: RuleId,
        expected: Option<Revision>,
        rule: Rule,
        purpose: Purpose,
    ) -> Result<Prepared, Error> {
        let guard = match expected {
            Some(_) => Some(self.edit_fence(caller, id, purpose).await?),
            None => None,
        };
        let (permission, admin) = self.admin(caller).await?;
        let custody = self.permit(purpose)?;
        evaluate::validate(rule)?;
        let old = self.store.get(id).await?;
        if old.as_ref().map(|row| row.state.status.revision) != expected {
            return Err(Error::Conflict);
        }
        if let Some(row) = &old {
            if row.deleted {
                return Err(Error::Conflict);
            }
            admin.visible(row.state.status.rule).await?;
        } else {
            self.store.check_new(id).await?;
        }
        admin.visible(rule).await?;
        let status = Status {
            id,
            revision: Revision(Uuid::new_v4()),
            rule,
            problem: None,
            deadline: None,
        };
        let enabled_at = self.access.now();
        let inputs = match rule.mode {
            Mode::Disabled => None,
            Mode::Enabled => Some(admin.inputs(status).await?),
        };
        let (checkpoint, condition) = if let Some(inputs) = &inputs {
            self.store.check_attempt_budget(id).await?;
            let (trigger, condition) = inputs.enable(status).await?;
            (Some(trigger), condition)
        } else {
            (None, None)
        };
        let row = Row {
            deleted: false,
            token: old.as_ref().and_then(|row| row.token),
            state: State {
                name: old
                    .as_ref()
                    .map(|row| row.state.name.clone())
                    .unwrap_or_default(),
                status,
                authority: permission.record(id, status.revision),
                checkpoint,
                condition,
                enabled_at,
                progress: Default::default(),
                history: old.map(|row| row.state.history).unwrap_or_default(),
            },
        };
        Ok(Prepared {
            row,
            _inputs: inputs,
            _admin: admin,
            _permission: permission,
            _rule: guard,
            _custody: custody,
        })
    }
}

async fn bounded<T>(operation: impl Future<Output = Result<T, Error>>) -> Result<T, Error> {
    let deadline = Instant::now() + READ_LIMIT;
    match timeout_at(deadline, operation).await {
        // Tokio polls the operation first, even when the timer is ready.
        // Reject late success before dispatching a write or disclosing data.
        // Preserve actual failures, especially store errors for supervision.
        Ok(Ok(_)) if Instant::now() >= deadline => Err(Problem::Unavailable.into()),
        Ok(result) => result,
        Err(_) => Err(Problem::Unavailable.into()),
    }
}

impl Rules for Automations {
    fn editor<'a>(
        &'a self,
        caller: &'a Caller,
        catalog: &'a dyn Catalog,
        request: Request,
    ) -> Operation<'a, Reply> {
        Box::pin(self.edit(caller, catalog, request))
    }

    fn list<'a>(&'a self, caller: &'a Caller) -> Operation<'a, Vec<Status>> {
        Box::pin(bounded(async move {
            let (_permission, admin) = self.admin(caller).await?;
            let _custody = self.custody()?;
            let mut statuses = Vec::new();
            for row in self.store.list().await? {
                let status = row.state.status;
                match admin.visible(status.rule).await {
                    Ok(()) => statuses.push(status),
                    // A reduced release must neither expose an omitted
                    // domain nor lose the rules it does administer.
                    Err(Error::Dependency(Problem::Missing)) => continue,
                    Err(error) => return Err(error),
                }
            }
            Ok(statuses)
        }))
    }

    fn save<'a>(
        &'a self,
        caller: &'a Caller,
        id: RuleId,
        expected: Option<Revision>,
        rule: Rule,
    ) -> Operation<'a, Status> {
        Box::pin(async move {
            let mut edit = bounded(self.prepare(caller, id, expected, rule, Purpose::Edit)).await?;
            self.store
                .commit(&mut edit.row, &[], Journal::Revision(expected))
                .await?;
            Ok(edit.row.state.status)
        })
    }

    fn preview<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Evaluation>> {
        Box::pin(bounded(async move {
            let (_permission, admin) = self.admin(caller).await?;
            let _custody = self.custody()?;
            let mut row = self.load(id).await?;
            let status = row.state.status;
            admin.visible(status.rule).await?;
            let inputs = admin.inputs(status).await?;
            Ok(self.plan(&mut row, &inputs).await?.evaluations)
        }))
    }

    fn history<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Run>> {
        Box::pin(bounded(async move {
            let (_permission, admin) = self.admin(caller).await?;
            let _custody = self.custody()?;
            let state = self.load(id).await?.state;
            admin.visible(state.status.rule).await?;
            for run in &state.history {
                admin.visible(run.rule).await?;
            }
            Ok(state.history.into())
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_ready_result_cannot_win_against_an_expired_preparation_budget() {
        let expired = Err(Problem::Unavailable.into());
        for (seconds, result, expected) in [
            (4, Ok(42), Ok(42)),
            (6, Ok(42), expired),
            (5, Ok(42), expired),
            (6, Err(Error::Store), Err(Error::Store)),
        ] {
            let (release, wait) = tokio::sync::oneshot::channel();
            let mut read = std::pin::pin!(bounded(async { wait.await.unwrap() }));
            assert!(futures_util::poll!(&mut read).is_pending());
            // Do not poll again until both the result and (for late
            // completions) the timer are ready. No scheduler race or I/O.
            tokio::time::advance(Duration::from_secs(seconds)).await;
            release.send(result).unwrap();
            assert_eq!(read.await, expected);
        }
    }
}
