//! Exercise the actual queue, worker, and API against both owner databases.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering::SeqCst},
    },
    time::Duration,
};

use chrono::{DateTime, Utc};
use prism3d_contracts::storage::objects_v1::{self, ByteStream, bind_owner};
use prism3d_contracts::{
    host::identity_v1::{Caller, CallerAudience, bind_caller_audience},
    slicer_v2::{
        Availability, CuratedProfile, Encoding, Engine, Estimates, Failure, Format, Invocation,
        Level, Maker, Message, Output, Plate, PlateId, Profiles, Progress, Read, Report, Settings,
        Stream, Summary, Target, Unavailable,
    },
};
use prism3d_storage::registry::LocalRegistry;
use sha2::{Digest, Sha256};
use slicer_service::{
    Database, Download, Engines, Error, Jobs, StartError, Temporary, VerifiedInput, Worker,
    model::{
        Change, Checksum, DraftId, Job, JobId, Phase, Printer, PrinterId, ProjectId, Request,
        RevisionId, Server, Source, State, Upload,
    },
    ports::{Access, Hold, Operation, Owner, Save, Scope},
};
use tokio::sync::Notify;
use uuid::Uuid;

#[path = "jobs/access.rs"]
mod access;
#[path = "jobs/api.rs"]
mod api;
#[path = "jobs/archive.rs"]
mod archive;
#[path = "jobs/edits.rs"]
mod edits;
#[path = "jobs/files.rs"]
mod files;

const fn id(value: u128) -> Uuid {
    Uuid::from_u128(value)
}
const USER: Owner = Owner(id(1));
const ADMIN: Owner = Owner(id(2));
const JOB: JobId = JobId(id(3));
const FIRST: PlateId = PlateId(id(4));
const SECOND: PlateId = PlateId(id(5));
const THIRD: PlateId = PlateId(id(6));
const RENDEZVOUS: Duration = Duration::from_secs(15);
const FILE: Source = Source::Library {
    project: ProjectId(id(7)),
    file: slicer_service::model::FileId(id(10)),
    revision: RevisionId(id(8)),
};
fn save_intent() -> Save {
    Save {
        destination: ProjectId(id(7)),
        save_id: id(9),
        name: "Spool holder · Plate 02".into(),
    }
}

struct Host {
    audience: CallerAudience,
    clock: AtomicI64,
    version: AtomicUsize,
    source_visible: AtomicBool,
}

fn scope_access(scope: Scope<'_>, owner: Owner, source_visible: bool) -> Result<(), Error> {
    if matches!(scope, Scope::Configure(_)) && owner != ADMIN {
        return Err(Error::Forbidden);
    }
    if let Scope::File(Source::Library { project, .. })
    | Scope::Slice(Source::Library { project, .. }, _) = scope
        && (project != ProjectId(id(7)) || !source_visible)
    {
        return Err(Error::Missing);
    }
    if let Scope::Slice(_, printer) = scope
        && printer
            .connected
            .is_some_and(|p| p.0 != id(100) && p.0 != id(101))
    {
        return Err(Error::Dependency);
    }
    Ok(())
}

impl Access for Host {
    fn now(&self) -> DateTime<Utc> {
        DateTime::from_timestamp(self.clock.load(SeqCst), 0).unwrap()
    }

    fn hold<'a>(&'a self, caller: &'a Caller, scope: Scope<'a>) -> Operation<'a, Hold> {
        Box::pin(async move {
            let owner = *self
                .audience
                .evidence::<Owner>(caller)
                .or(Err(Error::Unauthorized))?;
            let version = self.version.load(SeqCst);
            if version == 0 {
                return Err(Error::Forbidden);
            }
            scope_access(scope, owner, self.source_visible.load(SeqCst))?;
            Ok(Hold {
                owner,
                guard: Box::new(()),
            })
        })
    }

    fn save<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        bytes: Download,
        intent: Save,
    ) -> Operation<'a, RevisionId> {
        Box::pin(async move {
            if intent.destination != save_intent().destination {
                return Err(Error::Forbidden);
            }
            assert_eq!(
                (hold.owner, job.request.source, plate, bytes.content().await),
                (USER, FILE, FIRST, vec![4, 42])
            );
            Ok(RevisionId(intent.save_id))
        })
    }

    fn save_device<'a>(
        &'a self,
        _: &'a Hold,
        _: &'a Job,
        _: PlateId,
        _: Download,
        _: axum::extract::Multipart,
    ) -> Operation<'a, slicer_service::ports::DeviceSaved> {
        Box::pin(async { Err(Error::Forbidden) })
    }

    fn save_batch<'a>(
        &'a self,
        _: slicer_service::ports::Selection<'a>,
        _: slicer_service::ports::Batch,
    ) -> Operation<'a, prism3d_contracts::slicer_v2::publication::SavedBatch> {
        Box::pin(async { Err(Error::Forbidden) })
    }
}

// This adapter is linked only by the integration test binary. A blocked slice
// is released by the test, never a timer or simulated client connection.
#[derive(Default)]
struct Tool {
    mode: AtomicUsize,
    started: Notify,
    release: Notify,
    version: AtomicUsize,
    streaming: Arc<Notify>,
}

impl Engine<VerifiedInput> for Tool {
    fn availability(&self, _: &Target, settings: &Settings) -> Availability {
        if let Settings::PrusaSlicer(native) = settings
            && native.overrides.contains_key("unknown")
        {
            return Availability::Unavailable(Unavailable::UnsupportedSettings);
        }
        match self.version.load(SeqCst) {
            2 => Availability::Unavailable(Unavailable::Isolation),
            n => Availability::Available {
                version: n.to_string(),
            },
        }
    }

    fn curated_profiles(&self) -> Vec<CuratedProfile> {
        let plan = request();
        vec![CuratedProfile {
            target: plan.printer.target,
            settings: plan.settings,
            preview: None,
        }]
    }

    fn slice<'a>(&'a self, plate: Plate<VerifiedInput>, report: Report<'a>) -> Invocation<'a> {
        Box::pin(async move {
            // The same verified lease can feed a local CLI by name or the
            // controlled stream adapter. Neither mode needs a scratch copy.
            let input = tokio::fs::metadata(plate.input.as_ref()).await.unwrap();
            assert!(input.is_file());
            assert_eq!(input.len(), plate.input_bytes);
            report(Progress::try_from(37).unwrap());
            self.started.notify_one();
            match self.mode.load(SeqCst) {
                1 => self.release.notified().await,
                2 => return Err(Failure::InvalidInput),
                3 => return Ok(file(plate.input, 0, Vec::new())),
                4 => {
                    let mut output = file(plate.input, plate.input_bytes, Vec::new());
                    output.summary.messages[0].text = "x".repeat(65536);
                    return Ok(output);
                }
                _ => {}
            }
            let mut suffix = vec![42];
            if let Settings::PrusaSlicer(native) = &plate.settings
                && let Some(height) = native.overrides.get("layer_height")
            {
                suffix.extend(height.as_bytes());
            }
            let mut output = file(plate.input, plate.input_bytes, suffix);
            match self.mode.load(SeqCst) {
                5 => output.size += 1,
                6 => output.size -= 1,
                9 => output.size = 512 * 1024 * 1024 + 1,
                10 => {
                    output.summary.format = match plate.id {
                        FIRST => Format::Gcode,
                        SECOND => Format::Bgcode,
                        _ => Format::SlicedThreeMf,
                    };
                }
                7 | 8 => {
                    output.stream = Box::new(Interrupted {
                        stream: output.stream,
                        started: self.streaming.clone(),
                        stall: self.mode.load(SeqCst) == 8,
                        first: true,
                    })
                }
                _ => {}
            }
            Ok(output)
        })
    }
}

struct Echo {
    input: VerifiedInput,
    suffix: std::io::Cursor<Vec<u8>>,
}

struct Interrupted {
    stream: Box<dyn Stream>,
    started: Arc<Notify>,
    stall: bool,
    first: bool,
}

impl Stream for Interrupted {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Read<'a> {
        Box::pin(async move {
            if self.first {
                self.first = false;
                return self.stream.read(buffer).await;
            }
            self.started.notify_one();
            if self.stall {
                std::future::pending::<()>().await;
            }
            Err(Failure::InvalidOutput)
        })
    }
}

impl Stream for Echo {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Read<'a> {
        Box::pin(async move {
            assert!(buffer.len() <= 64 * 1024);
            let n = self.input.read(buffer).await?;
            if n != 0 {
                return Ok(n);
            }
            Ok(std::io::Read::read(&mut self.suffix, buffer).unwrap())
        })
    }
}

#[tokio::test]
async fn a_short_long_or_broken_output_never_becomes_a_download() {
    for mode in [5, 6, 7] {
        let mut f = Fixture::new(false).await;
        f.tool.mode.store(mode, SeqCst);
        f.submit(&[FIRST]).await;
        f.worker.step().await.unwrap();
        assert_eq!(
            f.job().await.plates[0].state,
            State::Failed(Failure::InvalidOutput)
        );
        assert!(matches!(
            f.jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Missing)
        ));
    }
}

#[tokio::test]
async fn cancelling_a_stalled_output_discards_the_partial_stream_and_allows_retry() {
    let mut f = Fixture::new(false).await;
    let job = f.submit(&[FIRST]).await;
    f.tool.mode.store(8, SeqCst);
    let cancel = async {
        f.tool.streaming.notified().await;
        f.jobs
            .change(&f.user, JOB, job.attempt, Change::Cancel)
            .await
            .unwrap()
    };
    let (worked, cancelled) = together(f.worker.step(), cancel).await;
    assert!(worked.unwrap());
    assert_eq!(cancelled.phase(), Phase::Cancelled);
    assert!(matches!(
        f.jobs.download(&f.user, JOB, FIRST).await,
        Err(Error::Missing)
    ));
    f.tool.mode.store(0, SeqCst);
    f.jobs
        .change(&f.user, JOB, job.attempt, Change::Retry)
        .await
        .unwrap();
    f.worker.step().await.unwrap();
    assert_eq!(f.job().await.phase(), Phase::Sliced);
}

fn file(input: VerifiedInput, size: u64, suffix: Vec<u8>) -> Output {
    Output {
        size: size + u64::try_from(suffix.len()).unwrap(),
        stream: Box::new(Echo {
            input,
            suffix: std::io::Cursor::new(suffix),
        }),
        summary: Summary {
            estimates: Estimates {
                print_seconds: Some(600),
                filaments: vec![prism3d_contracts::slicer_v2::Material {
                    total_milligrams: Some(1500),
                    support_milligrams: Some(260),
                    purge_milligrams: None,
                }],
            },
            format: Format::SlicedThreeMf,
            messages: vec![Message {
                level: Level::Warning,
                code: "skipped".into(),
                text: "Example".into(),
                part: None,
                layer: Some(2),
                position_microns: Some([1, 2, 3]),
            }],
        },
    }
}

trait SmallDownload {
    async fn content(self) -> Vec<u8>;
}

impl SmallDownload for Download {
    async fn content(mut self) -> Vec<u8> {
        assert!(self.size < 64);
        let mut bytes = Vec::new();
        let mut buf = [0; 3];
        loop {
            let n = self.stream.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&buf[..n]);
        }
        assert_eq!(checksum(&bytes), self.checksum);
        bytes
    }
}

enum Db {
    Sqlite(tempfile::TempDir),
    Postgres(test_support::Postgres, tempfile::TempDir),
}

impl Db {
    async fn plate_count(&self) -> i64 {
        let sql = "SELECT count(*) FROM slice_plates";
        match self {
            Self::Postgres(db, _) => sqlx::query_scalar(sql).fetch_one(&db.pool).await.unwrap(),
            Self::Sqlite(root) => {
                use sqlx::ConnectOptions;
                let mut connection = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(root.path().join("slicer.sqlite3"))
                    .read_only(true)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query_scalar(sql)
                    .fetch_one(&mut connection)
                    .await
                    .unwrap()
            }
        }
    }

    async fn new(pg: bool) -> Self {
        if pg {
            Self::Postgres(test_support::postgres().await, tempfile::tempdir().unwrap())
        } else {
            Self::Sqlite(tempfile::tempdir().unwrap())
        }
    }

    fn root(&self) -> std::path::PathBuf {
        match self {
            Self::Sqlite(root) | Self::Postgres(_, root) => root.path().canonicalize().unwrap(),
        }
    }

    async fn temporary(&self) -> Temporary {
        self.bounded(4 * 1024 * 1024 * 1024).await
    }

    async fn bounded(&self, budget: u64) -> Temporary {
        use std::os::unix::fs::DirBuilderExt;
        let root = self.root();
        let library = root.join("library");
        let cache = root.join("temporary");
        for dir in [&library, &cache] {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .unwrap();
        }
        let storage = sqlx::sqlite::SqlitePoolOptions::new()
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(root.join("storage.sqlite3"))
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        let registry = Arc::new(
            LocalRegistry::sqlite(storage, [("local".to_owned(), library)].into())
                .await
                .unwrap(),
        );
        let location = registry
            .initialize_fresh_local(id(700).into(), "local", "Library")
            .await
            .unwrap();
        let (grant, access) = bind_owner(id(701).into());
        Temporary {
            grant,
            area: registry.temporary(access, location.id, cache, budget),
        }
    }

    async fn open(&self, host: Arc<Host>, engines: Engines) -> (Arc<Jobs>, Worker) {
        self.reopen(host, engines, self.temporary().await)
            .await
            .unwrap()
    }

    async fn reopen(
        &self,
        host: Arc<Host>,
        engines: Engines,
        temporary: Temporary,
    ) -> Result<(Arc<Jobs>, Worker), StartError> {
        let path;
        let db = match self {
            Self::Sqlite(root) => {
                path = root.path().join("slicer.sqlite3");
                Database::Sqlite(&path)
            }
            Self::Postgres(pg, _) => Database::Postgres(&pg.url),
        };
        Jobs::open(db, host, engines, temporary).await
    }
}

struct Fixture {
    jobs: Arc<Jobs>,
    worker: Worker,
    user: Arc<Caller>,
    admin: Arc<Caller>,
    host: Arc<Host>,
    tool: Arc<Tool>,
    db: Db,
}

impl Fixture {
    async fn new(pg: bool) -> Self {
        Self::with_tools(pg, engines).await
    }

    async fn with_tools(pg: bool, tools: fn(&Arc<Tool>) -> Engines) -> Self {
        let db = Db::new(pg).await;
        let (issuer, audience) = bind_caller_audience();
        let host = Arc::new(Host {
            audience,
            clock: AtomicI64::new(100),
            version: AtomicUsize::new(1),
            source_visible: AtomicBool::new(true),
        });
        let tool = Arc::new(Tool::default());
        let (jobs, worker) = db.open(host.clone(), tools(&tool)).await;
        Self {
            jobs,
            worker,
            user: Arc::new(issuer.issue(USER)),
            admin: Arc::new(issuer.issue(ADMIN)),
            host,
            tool,
            db,
        }
    }

    async fn submit(&self, ids: &[PlateId]) -> Job {
        self.jobs
            .submit(&self.user, request(), uploads(ids))
            .await
            .unwrap()
    }

    async fn job(&self) -> Job {
        status(&self.jobs, &self.user).await
    }
}

async fn status(jobs: &Jobs, user: &Caller) -> Job {
    let jobs = jobs.for_file(user, FILE).await.unwrap();
    assert_eq!(jobs.len(), 1);
    jobs.into_iter().next().unwrap()
}

// A worker that exits before the controlled tool starts must not leave the
// other side of the test waiting forever on a notification.
async fn together<A: Future, B: Future>(worker: A, control: B) -> (A::Output, B::Output) {
    tokio::time::timeout(RENDEZVOUS, async { tokio::join!(worker, control) })
        .await
        .expect("worker/tool rendezvous")
}

async fn progress(jobs: &Jobs, user: &Caller, index: usize) {
    loop {
        let job = status(jobs, user).await;
        assert_eq!(job.phase(), Phase::Running);
        if job.plates[index].state == State::Running(Progress::try_from(37).unwrap()) {
            break;
        }
        tokio::task::yield_now().await;
    }
}

fn engines(tool: &Arc<Tool>) -> Engines {
    let mut engines = Engines::new();
    engines.insert(Server::PrusaSlicer, tool.clone());
    engines
}

#[tokio::test]
async fn idle_worker_wakes_on_an_explicit_submission_without_a_browser_poll() {
    let f = Fixture::new(false).await;
    let mut worker = Box::pin(f.worker.run());
    // Poll to the first pending read; submission must wake an idle worker.
    tokio::select! {
        biased;
        outcome = &mut worker => panic!("worker exited: {outcome:?}"),
        () = tokio::task::yield_now() => {}
    }
    let done = async {
        f.jobs
            .submit(&f.user, request(), uploads(&[FIRST]))
            .await
            .unwrap();
        f.tool.started.notified().await;
        while status(&f.jobs, &f.user).await.phase() != Phase::Sliced {
            tokio::task::yield_now().await;
        }
    };
    tokio::select! {
        outcome = &mut worker => panic!("worker exited: {outcome:?}"),
        result = tokio::time::timeout(Duration::from_secs(3), done) => result.unwrap(),
    }
    drop(worker);
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, FIRST)
            .await
            .unwrap()
            .content()
            .await,
        vec![4, 42]
    );
}

fn profiles() -> Profiles {
    Profiles {
        printer: "Core".into(),
        process: "Fine".into(),
        filaments: vec!["PLA".into()],
        overrides: Default::default(),
    }
}

fn request() -> Request {
    Request {
        id: JOB,
        source: FILE,
        choice: None,
        settings: Settings::PrusaSlicer(profiles()),
        printer: Printer {
            connected: None,
            target: Target {
                maker: Maker::Prusa,
                model: "Core".into(),
                nozzle_microns: 400.try_into().unwrap(),
            },
        },
    }
}

fn checksum(bytes: &[u8]) -> Checksum {
    Checksum(Sha256::digest(bytes).into())
}

struct SourceBytes(std::io::Cursor<Vec<u8>>);

impl ByteStream for SourceBytes {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> objects_v1::Operation<'a, usize> {
        Box::pin(async move { Ok(std::io::Read::read(&mut self.0, buffer).unwrap()) })
    }
}

fn uploads(plates: &[PlateId]) -> Vec<Upload> {
    plates
        .iter()
        .map(|&plate| Upload {
            plate,
            settings: None,
            encoding: if plate == FIRST {
                Encoding::ThreeMf
            } else {
                Encoding::Stl
            },
            input_bytes: 1,
            checksum: checksum(&[u8::try_from(plate.0.as_u128()).unwrap()]),
            stream: Box::new(SourceBytes(std::io::Cursor::new(vec![
                u8::try_from(plate.0.as_u128()).unwrap(),
            ]))),
        })
        .collect()
}

#[tokio::test]
async fn lost_submission_and_explicit_retry_have_different_identities_and_preserve_success() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        let queued = f.submit(&[FIRST, SECOND, THIRD]).await;
        assert_eq!(queued.phase(), Phase::Waiting);
        assert_eq!(f.submit(&[FIRST, SECOND, THIRD]).await, queued);
        let changed = f.jobs.submit(&f.user, request(), uploads(&[FIRST])).await;
        assert!(matches!(changed, Err(Error::Conflict)));
        assert!(matches!(
            f.jobs
                .change(&f.user, JOB, queued.attempt, Change::Retry)
                .await,
            Err(Error::Conflict)
        ));
        assert!(f.worker.step().await.unwrap());
        f.tool.mode.store(2, SeqCst);
        assert!(f.worker.step().await.unwrap());
        assert!(f.worker.step().await.unwrap());
        let mixed = f.job().await;
        assert_eq!(mixed.phase(), Phase::Mixed);
        assert_eq!(mixed.plates[1].state, State::Failed(Failure::InvalidInput));
        let output = f.jobs.download(&f.user, JOB, FIRST).await.unwrap();
        assert_eq!(output.summary.estimates.print_seconds, Some(600));
        assert_eq!(output.summary.messages[0].position_microns, Some([1, 2, 3]));
        assert_eq!(output.content().await, vec![4, 42]);
        f.jobs
            .change(&f.user, JOB, queued.attempt, Change::Edit(THIRD))
            .await
            .unwrap();
        let retry = f
            .jobs
            .change(&f.user, JOB, queued.attempt, Change::Retry)
            .await
            .unwrap();
        assert_ne!(retry.attempt, queued.attempt);
        assert_eq!(retry.plates[0], mixed.plates[0]);
        assert_eq!(retry.plates[1].state, State::Waiting);
        assert_eq!(retry.plates[2].state, State::Edited);
        assert!(matches!(
            f.jobs
                .change(&f.user, JOB, queued.attempt, Change::Cancel)
                .await,
            Err(Error::Conflict)
        ));
        f.tool.mode.store(0, SeqCst);
        assert!(f.worker.step().await.unwrap());
        assert!(!f.worker.step().await.unwrap());
        assert_eq!(
            f.jobs
                .download(&f.user, JOB, SECOND)
                .await
                .unwrap()
                .content()
                .await,
            vec![5, 42]
        );
        assert!(matches!(
            f.jobs
                .change(&f.user, JOB, retry.attempt, Change::Retry)
                .await,
            Err(Error::Conflict)
        ));
    }
}

#[tokio::test]
async fn a_restart_reexecutes_only_interrupted_and_waiting_plates_after_tab_close() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        f.submit(&[FIRST, SECOND, THIRD]).await;
        f.worker.step().await.unwrap();
        tokio::time::timeout(RENDEZVOUS, f.tool.started.notified())
            .await
            .unwrap();
        f.tool.mode.store(1, SeqCst);
        let completed = f.job().await.plates.remove(0);
        let running = tokio::spawn(f.worker.run());
        tokio::time::timeout(RENDEZVOUS, f.tool.started.notified())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), progress(&f.jobs, &f.user, 1))
            .await
            .unwrap();
        running.abort();
        assert!(running.await.unwrap_err().is_cancelled());
        drop(f.jobs);
        f.tool.mode.store(0, SeqCst);
        let (jobs, mut worker) = f.db.open(f.host, engines(&f.tool)).await;
        worker.step().await.unwrap();
        worker.step().await.unwrap();
        assert!(!worker.step().await.unwrap());
        let job = status(&jobs, &f.user).await;
        assert_eq!(job.phase(), Phase::Sliced);
        assert_eq!(job.plates[0], completed);
        assert!(job.plates[1].restarted);
        assert!(!job.plates[2].restarted);
    }
}

#[tokio::test]
async fn cancel_and_edit_stop_running_work_without_replacing_completed_siblings() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        let job = f.submit(&[FIRST, SECOND, THIRD]).await;
        f.worker.step().await.unwrap();
        tokio::time::timeout(RENDEZVOUS, f.tool.started.notified())
            .await
            .unwrap();
        f.tool.mode.store(1, SeqCst);
        let edit = async {
            f.tool.started.notified().await;
            f.jobs
                .change(&f.user, JOB, job.attempt, Change::Edit(SECOND))
                .await
                .unwrap()
        };
        let (done, edited) = together(f.worker.step(), edit).await;
        assert!(done.unwrap());
        assert_eq!(edited.plates[1].state, State::Edited);
        assert_eq!(edited.plates[2].state, State::Waiting);
        let cancel = async {
            f.tool.started.notified().await;
            f.jobs
                .change(&f.user, JOB, job.attempt, Change::Cancel)
                .await
                .unwrap()
        };
        let (done, cancelled) = together(f.worker.step(), cancel).await;
        assert!(done.unwrap());
        assert_eq!(cancelled.plates[0], edited.plates[0]);
        assert_eq!(cancelled.plates[2].state, State::Cancelled);
        assert!(!f.worker.step().await.unwrap());
        assert!(matches!(
            f.jobs.download(&f.user, JOB, SECOND).await,
            Err(Error::Missing)
        ));
    }
}

#[tokio::test]
async fn expiry_starts_at_completion_and_never_deletes_live_jobs() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        f.submit(&[FIRST]).await;
        f.host.clock.store(100_000, SeqCst);
        assert!(f.worker.step().await.unwrap());
        assert_eq!(f.job().await.expires.unwrap().timestamp(), 186_400);
        f.host.clock.store(186_399, SeqCst);
        assert_eq!(
            f.jobs
                .save(&f.user, JOB, FIRST, save_intent())
                .await
                .unwrap(),
            RevisionId(id(9))
        );
        f.host.clock.store(186_400, SeqCst);
        assert!(f.jobs.for_file(&f.user, FILE).await.unwrap().is_empty());
        assert!(matches!(
            f.jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Missing)
        ));
        assert!(!f.worker.step().await.unwrap());
        assert_eq!(f.db.plate_count().await, 0);
    }
}
