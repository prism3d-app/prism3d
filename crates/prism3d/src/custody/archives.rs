//! Release-only scheduling of logical archive releases. No timer is installed
//! by opening an owner, registering a snapshot port or starting a package.

use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use chrono::{DateTime, Utc};
use prism3d_contracts::snapshots_v1::{HandoffScope, History, ScopeAccess, SnapshotError};
use prism3d_contracts::storage::objects_v1::{OwnerId, bind_owner};
use prism3d_host::HostPool;
use prism3d_host::snapshots::{Coordinator, HostImage};
use prism3d_observations::{Observations, StartError, archive::ArchiveError};
use tokio::sync::oneshot;
use tokio::task::{JoinError, JoinHandle};
use uuid::Uuid;

use super::{Installation, Owners, Session, Witness};

/// Keep the exact history used to admit the owner, not a second assertion
/// about an already-open database supplied when scheduling work.
#[derive(Clone)]
pub struct ArchiveOwner {
    history: History,
    owner: Arc<Observations>,
}

impl ArchiveOwner {
    /// Open the release's one Observations owner under deployment exclusion.
    ///
    /// # Errors
    /// Refuses an unavailable, incompatible or differently enrolled store.
    pub async fn sqlite(path: &Path, history: History) -> Result<Self, StartError> {
        Ok(Self {
            owner: Arc::new(Observations::sqlite(path, history).await?),
            history,
        })
    }

    /// Open the explicitly selected PostgreSQL owner instead of SQLite.
    ///
    /// # Errors
    /// Refuses an invalid URL, unavailable store or conflicting history.
    pub async fn postgres(url: &str, history: History) -> Result<Self, StartError> {
        Ok(Self {
            owner: Arc::new(Observations::postgres(url, history).await?),
            history,
        })
    }

    /// Share this owner and its notification channels with other release
    /// adapters, including `Observations::printer_history`.
    #[must_use]
    pub fn observations(&self) -> &Arc<Observations> {
        &self.owner
    }
}

/// Snapshot authority and the corresponding single-use maintenance runner.
pub struct ArchiveRelease<W> {
    /// Keep this port alive until shutdown. Maintenance never keeps Host alive.
    pub snapshots: Arc<Coordinator<Session<W>>>,
    /// Start only when the deployment is ready for replay.
    pub maintenance: Maintenance<W>,
}

impl<W: Witness> Installation<W> {
    /// Register the Observations image and maintenance against the same
    /// database, namespace and Host session. Supply only the other peers.
    ///
    /// # Errors
    /// Refuses conflicting history, absent namespace or failed registration.
    pub fn bind_archives(
        self: &Arc<Self>,
        pool: HostPool,
        access: ScopeAccess<HandoffScope>,
        mut owners: Owners,
        owner: &ArchiveOwner,
        image: HostImage,
    ) -> Result<ArchiveRelease<W>, SnapshotError> {
        let namespace = image.namespace;
        if Uuid::from(namespace).is_nil() {
            return Err(SnapshotError::Uncertain);
        }
        owners.peers.push(owner.observations().snapshot(image));
        let snapshots = self.bind_session(pool, access, owners, Some(owner.history))?;
        let maintenance = Maintenance {
            installation: self.clone(),
            host: Arc::downgrade(&snapshots),
            owner: owner.clone(),
            namespace,
        };
        Ok(ArchiveRelease {
            snapshots,
            maintenance,
        })
    }
}

/// Bound once, so neither a caller nor a later registration can redirect work.
#[must_use]
pub struct Maintenance<W> {
    installation: Arc<Installation<W>>,
    host: Weak<Coordinator<Session<W>>>,
    owner: ArchiveOwner,
    namespace: OwnerId,
}

/// Independent outcome of one queue's slot in a maintenance turn.
#[derive(Debug)]
pub enum Step {
    /// The previous attempt failed. Leave one whole interval for recovery.
    Backoff,
    /// No matching obligation was found.
    Idle,
    /// The owner settled the named archive.
    Settled(Uuid),
    /// The obligation remains with the owner, not an in-memory retry list.
    Failed(ArchiveError),
}

/// Results of one completed turn, including the immediate startup turn.
#[derive(Debug)]
pub struct Turn {
    /// At most one unconfirmed tombstone.
    pub retry: Step,
    /// At most one newly due archive.
    pub deadline: Step,
}

/// Terminal failures require the supervisor to intervene before restarting.
#[derive(Debug, thiserror::Error)]
pub enum Stopped {
    /// No further work on either queue is authorized.
    #[error(transparent)]
    Custody(#[from] SnapshotError),
    /// A failed worker cannot attest to a successful drain.
    #[error(transparent)]
    Worker(#[from] JoinError),
}

/// Dropping the handle signals stop, never aborts an admitted owner future.
#[must_use = "retain and drain before replacing the release or stopping Tokio"]
pub struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<Result<(), SnapshotError>>,
}

impl Worker {
    /// Supervise until failure or a release shutdown signal, then drain.
    /// Cancelling this wait signals stop but does not prove a drain.
    ///
    /// # Errors
    /// Reports lost custody or a failed worker.
    pub async fn run_until(mut self, shutdown: impl Future<Output = ()>) -> Result<(), Stopped> {
        tokio::select! {
            result = &mut self.task => result??,
            () = shutdown => {
                drop(self.stop);
                self.task.await??;
            }
        }
        Ok(())
    }

    /// Stop and wait for any admitted work to finish.
    ///
    /// # Errors
    /// Reports lost custody or a failed worker.
    pub async fn shutdown(self) -> Result<(), Stopped> {
        self.run_until(std::future::ready(())).await
    }
}

// One archive can require thousands of releases. Delay from completion to
// avoid bursts after a slow turn; one minute keeps idle polling infrequent.
const INTERVAL: Duration = Duration::from_secs(60);

impl<W: Witness> Maintenance<W> {
    /// Start immediately with the deployment's trusted UTC clock. Report
    /// each completed turn outside custody; the observer must not block.
    ///
    /// # Panics
    /// Must run inside the release's Tokio runtime.
    pub fn start(
        self,
        now: impl Fn() -> DateTime<Utc> + Send + Sync + 'static,
        report: impl FnMut(Turn) + Send + 'static,
    ) -> Worker {
        let (stop, stopped) = oneshot::channel();
        let task = tokio::spawn(self.run(stopped, now, report));
        Worker { stop, task }
    }

    async fn run(
        self,
        mut stopped: oneshot::Receiver<()>,
        now: impl Fn() -> DateTime<Utc>,
        mut report: impl FnMut(Turn),
    ) -> Result<(), SnapshotError> {
        let (grant, access) = bind_owner(self.namespace);
        let port = self.installation.storage().objects(access);
        let archives = self.owner.observations().archives(&port, &grant);
        let mut retry_failed = false;
        let mut deadline_failed = false;
        loop {
            let retry = self
                .step(&mut stopped, retry_failed, archives.retry_release())
                .await?;
            let Some(retry) = retry else { return Ok(()) };
            let due = async { archives.expire_due(now()).await };
            let Some(deadline) = self.step(&mut stopped, deadline_failed, due).await? else {
                return Ok(());
            };
            retry_failed = matches!(retry, Step::Failed(_));
            deadline_failed = matches!(deadline, Step::Failed(_));
            report(Turn { retry, deadline });
            tokio::select! {
                _ = &mut stopped => return Ok(()),
                () = tokio::time::sleep(INTERVAL) => (),
            }
        }
    }

    async fn step(
        &self,
        stopped: &mut oneshot::Receiver<()>,
        backoff: bool,
        work: impl Future<Output = Result<Option<Uuid>, ArchiveError>>,
    ) -> Result<Option<Step>, SnapshotError> {
        // Only admission is cancellable. Once polled, the owner future must
        // drain through the final Storage release and journal acknowledgement.
        let _writer = tokio::select! {
            biased;
            _ = stopped => return Ok(None),
            result = self.installation.writer(self.owner.history) => result?,
        };
        // A new coordinator can have the same history. The writer excludes
        // rebinding, so check for the original Host *after* waiting for a cut.
        self.host.upgrade().ok_or(SnapshotError::Unavailable)?;
        if backoff {
            return Ok(Some(Step::Backoff));
        }
        self.outcome(work.await).map(Some)
    }

    fn outcome(&self, result: Result<Option<Uuid>, ArchiveError>) -> Result<Step, SnapshotError> {
        match result {
            Ok(Some(id)) => Ok(Step::Settled(id)),
            Ok(None) => Ok(Step::Idle),
            // An owner transaction detected a rollback. Fence the whole
            // session across rebinds, even if subsequent reads would match.
            Err(ArchiveError::Diverged) => {
                *self
                    .installation
                    .quarantine
                    .lock()
                    .map_err(|_poisoned| SnapshotError::Uncertain)? = Some(self.owner.history);
                Err(SnapshotError::Diverged)
            }
            Err(error) => Ok(Step::Failed(error)),
        }
    }
}
