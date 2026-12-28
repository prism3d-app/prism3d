//! Private server slicing. The release supplies Host, Projects and the installed tools.

mod http;
pub mod model;
pub mod ports;
mod store;
mod worker;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use prism3d_contracts::{
    host::identity_v1::Caller,
    slicer_v1::{Availability, Engine, Output, PlateId, Unavailable},
};
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

pub use http::routes;
use model::{
    Attempt, Change, Checksum, Job, JobId, Printer, Record, Request, RevisionId, Server, Source,
    State, Upload,
};
use ports::{Access, Actor, Hold, Save, Scope};
pub use store::StartError;
use store::Store;
pub use worker::Worker;

/// Domain failures. Never expose SQL, process logs or file contents via HTTP.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("sign in to slice")]
    Unauthorized,
    #[error("access denied")]
    Forbidden,
    #[error("no such job or result")]
    Missing,
    #[error("invalid slice request")]
    Invalid,
    #[error("the operation conflicts with the current run")]
    Conflict,
    #[error("slice limit exceeded")]
    Limit,
    #[error("a plate is already being uploaded")]
    Busy,
    #[error("the selected slicer is unavailable")]
    Unavailable(Unavailable),
    #[error("a required owner is unavailable")]
    Dependency,
    #[error("the stored bytes do not match the job")]
    Integrity,
    #[error("slice database operation failed")]
    Store(#[from] sqlx::Error),
    #[error("invalid slice document")]
    Document(#[from] serde_json::Error),
}

/// The release selects a single dedicated store, not a peer's pool.
pub enum Database<'a> {
    Sqlite(&'a Path),
    Postgres(&'a str),
}

/// Release-supplied, compile-time adapters. An absent engine is not simulated.
pub type Engines = HashMap<Server, Arc<dyn Engine>>;

/// Private job API. The gate serializes short read-modify-write operations;
/// it is never held while slicing, waiting for permission or saving to Projects.
pub struct Jobs {
    store: Store,
    access: Arc<dyn Access>,
    engines: Engines,
    gate: Mutex<()>,
    upload: tokio::sync::Semaphore,
    wake: Notify,
}

impl Jobs {
    /// Mount once under the release's exclusive writer and verified history.
    /// The release owns the returned worker and its shutdown.
    /// # Errors
    /// Rejects a shared, invalid or unmigratable store.
    pub async fn open(
        database: Database<'_>,
        access: Arc<dyn Access>,
        engines: Engines,
    ) -> Result<(Arc<Self>, Worker), StartError> {
        let store = match database {
            Database::Sqlite(path) => Store::sqlite(path).await?,
            Database::Postgres(url) => Store::postgres(url).await?,
        };
        let jobs = Arc::new(Self {
            store,
            access,
            engines,
            gate: Mutex::new(()),
            upload: tokio::sync::Semaphore::new(1),
            wake: Notify::new(),
        });
        Ok((jobs.clone(), Worker::new(jobs)))
    }

    async fn hold(&self, actor: Actor<'_>, scope: Scope<'_>) -> Result<Hold, Error> {
        // A verification outage must not stall the only worker.
        tokio::time::timeout(Duration::from_secs(5), self.access.hold(actor, scope))
            .await
            .map_err(|_| Error::Dependency)?
    }

    /// Resolve the current per-printer preference without selecting a fallback.
    /// # Errors
    /// Refuses inaccessible printers and missing admission.
    pub async fn preferred(&self, caller: &Caller, printer: &Printer) -> Result<Server, Error> {
        printer.validate()?;
        let _hold = self
            .hold(Actor::User(caller), Scope::Preferences(printer))
            .await?;
        self.store.preferred(printer).await
    }

    /// Set a shared preference under the Host administration fence.
    /// # Errors
    /// Refuses non-Admins and inaccessible printers.
    pub async fn prefer(
        &self,
        caller: &Caller,
        printer: &Printer,
        server: Server,
    ) -> Result<(), Error> {
        printer.validate()?;
        let _hold = self
            .hold(Actor::User(caller), Scope::Configure(printer))
            .await?;
        self.store.prefer(printer, server).await
    }

    fn installed(&self, request: &Request, server: Server) -> Availability {
        match self.engines.get(&server) {
            Some(engine) => engine.availability(&request.printer.target, &request.settings),
            None => Availability::Unavailable(Unavailable::NotInstalled),
        }
    }

    /// Check a target and native settings before sending any plate bytes.
    /// # Errors
    /// Refuses mismatched settings, missing admission or inaccessible input.
    pub async fn availability(
        &self,
        caller: &Caller,
        request: &Request,
    ) -> Result<Availability, Error> {
        let _hold = self.admit(caller, request).await?;
        let server = self.select(request).await?;
        Ok(self.installed(request, server))
    }

    async fn select(&self, request: &Request) -> Result<Server, Error> {
        let server = match request.choice {
            Some(server) => server,
            None => self.store.preferred(&request.printer).await?,
        };
        server.validate(&request.settings)?;
        Ok(server)
    }

    async fn admit(&self, caller: &Caller, request: &Request) -> Result<Hold, Error> {
        self.hold(
            Actor::User(caller),
            Scope::Slice(request.source, &request.printer),
        )
        .await
    }

    /// Accept the entire snapshot atomically. An identical submission after a
    /// lost response resolves the existing attempt, even if defaults changed.
    /// # Errors
    /// Refuses changed intent, a full queue or an unsupported engine.
    pub async fn submit(
        &self,
        caller: &Caller,
        request: Request,
        uploads: Vec<Upload>,
    ) -> Result<Job, Error> {
        let plates = model::describe(&request, &uploads)?;
        let hold = self.admit(caller, &request).await?;
        let _gate = self.gate.lock().await;
        let now = self.access.now();
        self.store.expire(now).await?;
        if let Some(old) = self.store.find(request.id).await? {
            let same = old.authority.owner == hold.authority.owner
                && old.job.request == request
                && old.job.plates.len() == plates.len()
                && old.job.plates.iter().zip(&plates).all(|(a, b)| {
                    a.id == b.id && a.checksum == b.checksum && a.encoding == b.encoding
                });
            return same.then_some(old.job).ok_or(Error::Conflict);
        }
        let server = self.select(&request).await?;
        let version = match self.installed(&request, server) {
            Availability::Available { version } => version,
            Availability::Unavailable(reason) => return Err(Error::Unavailable(reason)),
        };
        let job = Job {
            request,
            server,
            version,
            plates,
            submitted: now,
            expires: None,
            attempt: Attempt(Uuid::new_v4()),
        };
        let record = Record {
            authority: hold.authority,
            job,
        };
        self.store.insert(&record, uploads).await?;
        self.wake.notify_one();
        Ok(record.job)
    }

    /// Resume private work on the same device draft or exact Library revision.
    /// # Errors
    /// Requires current access to that exact file.
    pub async fn for_file(&self, caller: &Caller, source: Source) -> Result<Vec<Job>, Error> {
        let hold = self.hold(Actor::User(caller), Scope::File(source)).await?;
        let records = self.store.list(Some(hold.authority.owner)).await?;
        let now = self.access.now();
        Ok(records
            .into_iter()
            .map(|row| row.job)
            .filter(|job| job.request.source == source && job.expires.is_none_or(|t| t > now))
            .collect())
    }

    async fn current(&self, id: JobId) -> Result<Record, Error> {
        self.store
            .find(id)
            .await?
            .filter(|row| row.job.expires.is_none_or(|t| t > self.access.now()))
            .ok_or(Error::Missing)
    }

    async fn owner(
        &self,
        caller: &Caller,
        id: JobId,
        retry: bool,
    ) -> Result<(Hold, Request), Error> {
        let record = self.current(id).await?;
        let request = &record.job.request;
        let hold = if retry {
            self.admit(caller, request).await?
        } else {
            self.hold(Actor::User(caller), Scope::File(request.source))
                .await?
        };
        if hold.authority.owner != record.authority.owner {
            return Err(Error::Missing);
        }
        Ok((hold, record.job.request))
    }

    /// Change exactly the observed attempt. Edits never replay the stale plate.
    /// # Errors
    /// Refuses stale attempts, inaccessible jobs and retries without unfinished plates.
    pub async fn change(
        &self,
        caller: &Caller,
        id: JobId,
        attempt: Attempt,
        change: Change,
    ) -> Result<Job, Error> {
        let (hold, request) = self.owner(caller, id, change == Change::Retry).await?;
        let _gate = self.gate.lock().await;
        let mut record = self.current(id).await?;
        if record.job.attempt != attempt
            || record.job.request != request
            || record.authority.owner != hold.authority.owner
        {
            return Err(Error::Conflict);
        }
        record.job.change(change, self.access.now())?;
        if change == Change::Retry {
            record.authority = hold.authority;
        }
        self.store.update(&record, None).await?;
        self.wake.notify_one();
        Ok(record.job)
    }

    async fn output(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
    ) -> Result<(Hold, Job, Output), Error> {
        let (hold, request) = self.owner(caller, id, false).await?;
        let _gate = self.gate.lock().await;
        let mut record = self.current(id).await?;
        if record.authority.owner != hold.authority.owner || record.job.request != request {
            return Err(Error::Missing);
        }
        let State::Sliced(file) = &record.job.plate(plate)?.state else {
            return Err(Error::Missing);
        };
        let bytes = self.store.bytes(id, plate, "output").await?;
        if file.checksum != Checksum::of(&bytes) {
            return Err(Error::Integrity);
        }
        let output = Output {
            summary: file.summary.clone(),
            bytes,
        };
        Ok((hold, record.job, output))
    }

    /// Download only this submitter's complete, verified result.
    /// # Errors
    /// Refuses missing access, expired jobs or damaged bytes.
    pub async fn download(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
    ) -> Result<Output, Error> {
        Ok(self.output(caller, id, plate).await?.2)
    }

    /// Explicitly save through Projects, independently of the temporary copy.
    /// # Errors
    /// Requires both exact result access and current destination write access.
    pub async fn save(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
        save: Save,
    ) -> Result<RevisionId, Error> {
        let (hold, job, output) = self.output(caller, id, plate).await?;
        self.access
            .save(&hold, &job, plate, output.bytes, save)
            .await
    }
}
