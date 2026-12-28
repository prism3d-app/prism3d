//! Private server slicing. Workspace supplies request access, Library and installed tools.

mod files;
mod http;
mod lookup;
pub mod model;
#[cfg(target_os = "linux")]
pub mod orca;
pub mod ports;
#[cfg(target_os = "linux")]
pub mod sandbox;
mod store;
mod worker;

use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use prism3d_contracts::{
    host::identity_v1::Caller,
    slicer_v2::{Availability, Engine, PlateId, Settings, Unavailable},
    storage::temporary_v1::Files,
};
use tokio::sync::{Mutex, Notify};
use uuid::Uuid;

pub use files::{Download, Temporary, VerifiedInput};
pub use http::routes;
pub use lookup::{Lookup, OpenPlate};
use model::{
    Attempt, Change, Job, JobId, PlateStatus, Printer, Record, Request, RevisionId, Server, Source,
    State,
};
use ports::{Access, Hold, Save, Scope};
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
    #[error("saving the slice timed out")]
    SaveTimeout,
    #[error("the server is busy")]
    Busy,
    #[error("no space left for this slice")]
    Space,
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
pub type Engines = HashMap<Server, Arc<dyn Engine<VerifiedInput>>>;

/// Private job API. The gate serializes short read-modify-write operations;
/// it is never held while slicing, waiting for permission or saving to Projects.
pub struct Jobs {
    store: Store,
    files: Arc<dyn Files>,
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
        temporary: Temporary,
    ) -> Result<(Arc<Self>, Worker), StartError> {
        let store = match database {
            Database::Sqlite(path) => Store::sqlite(path).await?,
            Database::Postgres(url) => Store::postgres(url).await?,
        };
        let files = store.mount(temporary, access.now()).await?;
        let jobs = Arc::new(Self {
            store,
            files,
            access,
            engines,
            gate: Mutex::new(()),
            upload: tokio::sync::Semaphore::new(1),
            wake: Notify::new(),
        });
        Ok((jobs.clone(), Worker::new(jobs)))
    }

    async fn hold(&self, caller: &Caller, scope: Scope<'_>) -> Result<Hold, Error> {
        // Bound verification separately from submission and the execution deadline.
        tokio::time::timeout(Duration::from_secs(5), self.access.hold(caller, scope))
            .await
            .or(Err(Error::Dependency))?
    }

    /// Resolve the current per-printer preference without selecting a fallback.
    /// # Errors
    /// Refuses inaccessible printers and missing admission.
    pub async fn preferred(&self, caller: &Caller, printer: &Printer) -> Result<Server, Error> {
        printer.validate()?;
        let _hold = self.hold(caller, Scope::Preferences(printer)).await?;
        self.store.preferred(printer).await
    }

    /// Set a shared preference after checking Workspace administration.
    /// # Errors
    /// Refuses non-Admins and inaccessible printers.
    pub async fn prefer(
        &self,
        caller: &Caller,
        printer: &Printer,
        server: Server,
    ) -> Result<(), Error> {
        printer.validate()?;
        let _hold = self.hold(caller, Scope::Configure(printer)).await?;
        self.store.prefer(printer, server).await
    }

    fn installed(&self, request: &Request, server: Server, settings: &Settings) -> Availability {
        match self.engines.get(&server) {
            Some(engine) => engine.availability(&request.printer.target, settings),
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
        Ok(self.installed(request, server, &request.settings))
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
        request.printer.validate()?;
        self.hold(caller, Scope::Slice(request.source, &request.printer))
            .await
    }

    fn build(
        &self,
        request: &Request,
        server: Server,
        plates: &[PlateStatus],
    ) -> Result<String, Error> {
        let version = match self.installed(request, server, &request.settings) {
            Availability::Available { version } => version,
            Availability::Unavailable(reason) => return Err(Error::Unavailable(reason)),
        };
        for plate in plates
            .iter()
            .filter(|plate| plate.settings != request.settings)
        {
            server.validate(&plate.settings)?;
            match self.installed(request, server, &plate.settings) {
                Availability::Available { version: build } if version == build => {}
                Availability::Available { .. } => {
                    return Err(Error::Unavailable(Unavailable::VersionChanged));
                }
                Availability::Unavailable(reason) => return Err(Error::Unavailable(reason)),
            }
        }
        Ok(version)
    }

    async fn preflight(
        &self,
        caller: &Caller,
        request: &Request,
        plates: &[PlateStatus],
    ) -> Result<(), Error> {
        model::validate(plates)?;
        let _hold = self.admit(caller, request).await?;
        if self.store.find(request.id).await?.is_some() {
            // Still verify every uploaded byte. A lost reply may refer to
            // a previously installed version or a different current default.
            return Ok(());
        }
        let server = self.select(request).await?;
        self.build(request, server, plates)?;
        Ok(())
    }

    async fn accept(
        &self,
        caller: &Caller,
        request: Request,
        uploads: Vec<files::Staged>,
    ) -> Result<Job, Error> {
        let plates: Vec<_> = uploads.iter().map(|u| u.plate.clone()).collect();
        let hold = self.admit(caller, &request).await?;
        let _gate = self.gate.lock().await;
        let now = self.access.now();
        self.expire(now).await?;
        if let Some(old) = self.store.find(request.id).await? {
            let same = old.owner == hold.owner
                && old.job.request == request
                && old.job.plates.len() == plates.len()
                && old.job.plates.iter().zip(&plates).all(|(a, b)| {
                    a.id == b.id
                        && a.checksum == b.checksum
                        && a.encoding == b.encoding
                        && a.settings == b.settings
                });
            return same.then_some(old.job).ok_or(Error::Conflict);
        }
        let server = self.select(&request).await?;
        let version = self.build(&request, server, &plates)?;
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
            owner: hold.owner,
            job,
        };
        self.store.insert(&record, uploads).await?;
        self.wake.notify_one();
        Ok(record.job)
    }

    /// Resume private work on the same draft or logical Library file.
    /// # Errors
    /// Requires current access to that exact file.
    pub async fn for_file(&self, caller: &Caller, source: Source) -> Result<Vec<Job>, Error> {
        let hold = self.hold(caller, Scope::File(source)).await?;
        let owner = hold.owner;
        drop(hold);
        let records = self.store.list(Some((owner, source))).await?;
        let now = self.access.now();
        let jobs: Vec<_> = records
            .into_iter()
            .map(|row| row.job)
            .filter(|job| job.expires.is_none_or(|t| t > now))
            .collect();
        let sources: Vec<_> = jobs.iter().map(|job| job.request.source).collect();
        let access = self.hold(caller, Scope::History(&sources)).await?;
        access.verify(owner)?;
        Ok(jobs)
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
        // A target refusal or outage must not reveal someone else's job.
        let mut hold = self.hold(caller, Scope::File(request.source)).await?;
        hold.verify(record.owner)?;
        if retry {
            drop(hold);
            hold = self.admit(caller, request).await?;
            hold.verify(record.owner)?;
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
            || record.owner != hold.owner
        {
            return Err(Error::Conflict);
        }
        record.job.change(change, self.access.now())?;
        if change == Change::Retry {
            self.store.retry(&record).await?;
        } else {
            self.store.update(&record, None).await?;
        }
        self.wake.notify_one();
        Ok(record.job)
    }

    async fn output(
        &self,
        caller: &Caller,
        id: JobId,
        plate: PlateId,
    ) -> Result<(Hold, Job, Download), Error> {
        let (hold, request) = self.owner(caller, id, false).await?;
        let _gate = self.gate.lock().await;
        let mut record = self.current(id).await?;
        if record.owner != hold.owner || record.job.request != request {
            return Err(Error::Missing);
        }
        let State::Sliced(file) = &record.job.plate(plate)?.state else {
            return Err(Error::Missing);
        };
        let object = self.store.object(id, plate, "output_id").await?;
        drop(_gate);
        let stream = self
            .files
            .open(files::reference(object, file.size, file.checksum))
            .await?;
        let output = Download {
            summary: file.summary.clone(),
            checksum: file.checksum,
            size: file.size,
            stream,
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
    ) -> Result<Download, Error> {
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
        self.access.save(&hold, &job, plate, output, save).await
    }
}
