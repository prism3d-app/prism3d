//! One owner for shared automation rules, timers and decisions.

mod evaluate;
mod input;
pub mod ports;
mod recovery;
mod store;
mod worker;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use prism3d_contracts::{
    automations_v1::{
        Error, Evaluation, Mode, Operation, Problem, Revision, Rule, RuleId, Rules, Run, Status,
    },
    host::identity_v1::Caller,
    snapshots_v1::History,
};
use prism3d_snapshots::{Config, owner_v2::Participant};
use tokio::{
    sync::{Mutex, OwnedMutexGuard},
    time::timeout,
};
use uuid::Uuid;

use evaluate::State;
use ports::{Access, Admin, Input};
pub use recovery::ReceiptPage;
pub use store::StartError;
use store::{Journal, Row, Store};

// Bound the whole authorization/read phase, not each individual check.
const READ_LIMIT: Duration = Duration::from_secs(5);

// Preparation can time out; a dispatched commit cannot. Carry its leases
// across the deadline boundary so edits and revocations stay ordered.
struct Prepared {
    row: Row,
    _input: Option<Input>,
    _admin: Box<dyn Admin>,
    _rule: Option<OwnedMutexGuard<()>>,
}

/// Trusted release handle. Expose only `dyn Rules` to the API adapter.
/// Open once under deployment writer exclusion with externally verified
/// history. Never bind an unreconciled restore as an ordinary restart.
pub struct Automations {
    store: Store,
    access: Arc<dyn Access>,
    fences: Mutex<HashMap<Uuid, Arc<Mutex<()>>>>,
    sweep: Mutex<()>,
}

impl Automations {
    /// Migrate a dedicated SQLite file before serving requests.
    /// # Errors
    /// Rejects another owner or unverified history.
    pub async fn sqlite(
        path: &Path,
        history: History,
        access: Arc<dyn Access>,
    ) -> Result<Self, StartError> {
        Ok(Self::new(Store::sqlite(path, history).await?, access))
    }

    /// Use a dedicated PostgreSQL database instead.
    /// # Errors
    /// Rejects invalid configuration, another owner or unverified history.
    pub async fn postgres(
        url: &str,
        history: History,
        access: Arc<dyn Access>,
    ) -> Result<Self, StartError> {
        Ok(Self::new(Store::postgres(url, history).await?, access))
    }

    fn new(store: Store, access: Arc<dyn Access>) -> Self {
        Self {
            store,
            access,
            fences: Mutex::default(),
            sweep: Mutex::default(),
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
        let fence = self.fences.lock().await.entry(id.0).or_default().clone();
        fence.lock_owned().await
    }

    async fn load(&self, id: RuleId) -> Result<Row, Error> {
        self.store.get(id).await?.ok_or(Error::Conflict)
    }

    async fn prepare(
        &self,
        caller: &Caller,
        id: RuleId,
        expected: Option<Revision>,
        rule: Rule,
    ) -> Result<Prepared, Error> {
        // Admit before looking up the rule. Never wait for the per-rule
        // fence while retaining a peer permission lock; worker order is
        // rule first, then Host and the resource owner.
        let guard = if expected.is_some() {
            drop(self.access.admin(caller).await?);
            self.load(id).await?;
            Some(self.fence(id).await)
        } else {
            None
        };
        let admin = self.access.admin(caller).await?;
        evaluate::validate(rule.trigger)?;
        let old = self.store.get(id).await?;
        if old.as_ref().map(|row| row.state.status.revision) != expected {
            return Err(Error::Conflict);
        }
        if let Some(row) = &old {
            admin.visible(row.state.status.rule).await?;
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
        let input = match rule.mode {
            Mode::Disabled => None,
            Mode::Enabled => Some(admin.input(status).await?),
        };
        let checkpoint = if let Some(input) = &input {
            self.store.check_attempt_budget(id).await?;
            let boundary = input.boundary(status)?;
            // Even an empty registration must verify its recovery grant
            // and checkpoint against the owner, not just a profile.
            input.page(status, boundary).await?;
            Some(boundary)
        } else {
            None
        };
        let row = Row {
            token: old.as_ref().and_then(|row| row.token),
            state: State {
                status,
                authority: admin.authority(),
                checkpoint,
                enabled_at,
                progress: Default::default(),
                history: old.map(|row| row.state.history).unwrap_or_default(),
            },
        };
        Ok(Prepared {
            row,
            _input: input,
            _admin: admin,
            _rule: guard,
        })
    }
}

async fn bounded<T>(operation: impl Future<Output = Result<T, Error>>) -> Result<T, Error> {
    match timeout(READ_LIMIT, operation).await {
        Ok(result) => result,
        Err(_) => Err(Problem::Unavailable.into()),
    }
}

impl Rules for Automations {
    fn list<'a>(&'a self, caller: &'a Caller) -> Operation<'a, Vec<Status>> {
        Box::pin(bounded(async move {
            let admin = self.access.admin(caller).await?;
            let mut statuses = Vec::new();
            for row in self.store.list().await? {
                let status = row.state.status;
                admin.visible(status.rule).await?;
                statuses.push(status);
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
            let mut edit = bounded(self.prepare(caller, id, expected, rule)).await?;
            self.store
                .commit(&mut edit.row, &[], Journal::Revision(expected))
                .await?;
            Ok(edit.row.state.status)
        })
    }

    fn preview<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Evaluation>> {
        Box::pin(bounded(async move {
            let admin = self.access.admin(caller).await?;
            let mut row = self.load(id).await?;
            let status = row.state.status;
            admin.visible(status.rule).await?;
            let input = admin.input(status).await?;
            let (_, evaluations) = self.plan(&mut row, &input).await?;
            Ok(evaluations)
        }))
    }

    fn history<'a>(&'a self, caller: &'a Caller, id: RuleId) -> Operation<'a, Vec<Run>> {
        Box::pin(bounded(async move {
            let admin = self.access.admin(caller).await?;
            let state = self.load(id).await?.state;
            admin.visible(state.status.rule).await?;
            for run in &state.history {
                admin.visible(run.rule).await?;
            }
            Ok(state.history.into())
        }))
    }
}
