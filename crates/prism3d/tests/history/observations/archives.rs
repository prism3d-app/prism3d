//! Reconstruct an interrupted selection from real printer polls, not a graph
//! or an invented print record. Only the printer and the policy editor are fakes.
use std::{num::NonZeroU16, path::Path, time::Duration};

use axum::{Json, Router, http::HeaderMap, routing::get};
use chrono::TimeDelta;
use printer_service::{
    database::Engine,
    print_archives::{PrintArchives, PrintAttempt, PrintOutcome, TerminalPrint},
};
use prism3d_contracts::{
    host::identity_v1::{Caller, IdentityError},
    machines::{MachineId, print_records_v1::RecordingThreshold},
    observations::{
        archives_v1::{
            ArchiveAccess, ArchiveId, ArchiveReader, Gap, GapReason, ReadError, Request, Slice,
        },
        capture_v1::{Consumer, Phase},
        measurements_v1::{
            Finite, HistoryReader, Observation, Quality, ReadPurpose, Reading, ResourceOwner,
            TimeRange, bind_reader,
        },
    },
    storage::objects_v1::{LocationId, bind_owner},
};
use prism3d_observations::{
    GraphExpiry,
    archive::{Archives, Attempt, Outcome, ReadLimits, Session},
    capture::{ArchivePolicy, Recorder, Sealed},
};
use prism3d_storage::registry::LocalRegistry;
use serde_json::json;
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use tokio::sync::watch;
use uuid::Uuid;

use super::{WAIT, Workshop, add, common};

#[path = "archives/http.rs"]
mod http;
#[path = "archives/live.rs"]
mod live;

// One heater so its committed idle reading also witnesses the final transition.
pub(super) type Report = (&'static str, f64, f64);

pub(super) fn printer(report: watch::Receiver<Report>) -> Router {
    printer_with(move || std::future::ready(*report.borrow()))
}

fn printer_with<F>(report: impl Fn() -> F + Clone + Send + Sync + 'static) -> Router
where
    F: Future<Output = Report> + Send + 'static,
{
    // A single Moonraker poll reads print_stats, then queries heaters and
    // possibly configuration separately. Advance only on the status query.
    let current = std::sync::Arc::new(tokio::sync::Mutex::new(("standby", 0.0, 25.0)));
    Router::new()
        .route(
            "/server/info",
            get(|| async { Json(json!({"result":{"components":["database"]}})) }),
        )
        .route(
            "/printer/objects/list",
            get(|| async { Json(json!({"result":{"objects":["print_stats","heater_bed"]}})) }),
        )
        .route(
            "/printer/objects/query",
            get(async move |axum::extract::RawQuery(query)| {
                let mut current = current.lock().await;
                if query
                    .as_deref()
                    .is_some_and(|q| q.split('&').any(|k| k == "virtual_sdcard"))
                {
                    *current = report().await;
                }
                let (state, flow, bed) = *current;
                Json(json!({"result":{"status":{
                    "print_stats":{"state":state,"filename":"same.gcode","filament_used":flow},
                    "heater_bed":{"temperature":bed,"target":65.0}
                }}}))
            }),
        )
}

pub(super) async fn wait<T>(mut lookup: impl AsyncFnMut() -> Option<T>) -> T {
    tokio::time::timeout(WAIT, async {
        let mut poll = tokio::time::interval(Duration::from_millis(25));
        loop {
            poll.tick().await;
            if let Some(value) = lookup().await {
                return value;
            }
        }
    })
    .await
    .expect("committed printer evidence")
}

// Use the independently selected graph receipt as an oracle for the original
// timestamp and ID. This grant never goes to the archive reader.
async fn measured(w: &Workshop, attempt: PrintAttempt, value: f64) -> Observation {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let reader = w.owner.reader(access);
    let grant = issuer.issue(attempt.binding, ReadPurpose::History).unwrap();
    let expected = Reading::Available {
        value: Finite::new(value).unwrap(),
        target: Finite::new(65.0),
        quality: Quality::Measured,
    };
    wait(async || {
        reader
            .latest(&grant)
            .await
            .unwrap()
            .observation
            .filter(|row| row.reading == expected)
    })
    .await
}

struct Run {
    terminal: TerminalPrint,
    samples: [Observation; 2],
}

async fn run(w: &Workshop, device: &watch::Sender<Report>, machine: MachineId, flow: f64) -> Run {
    let machines = PrintArchives::new(w.db.pool.clone());
    device.send(("printing", 0.0, 42.0)).unwrap();
    let attempt = wait(async || machines.active(machine, "bed").await.unwrap()).await;
    assert_eq!(attempt.threshold, RecordingThreshold::FirstFlow);
    assert_eq!(attempt.target.machine, machine);
    assert_eq!(attempt.binding.series.device, Uuid::from(machine).into());
    assert_eq!(
        Uuid::from(attempt.binding.revision),
        Uuid::from(attempt.target.revision)
    );
    assert_eq!(machines.terminal(attempt.job, "bed").await.unwrap(), None);
    device.send(("printing", 0.0, 51.25)).unwrap();
    let warm = measured(w, attempt, 51.25).await;
    device.send(("printing", flow, 63.5)).unwrap();
    let hot = measured(w, attempt, 63.5).await;
    device.send(("cancelled", flow, 40.0)).unwrap();
    measured(w, attempt, 40.0).await;
    let terminal = wait(async || machines.confirm(attempt, "bed").await.unwrap()).await;
    assert_eq!(terminal.attempt, attempt);
    assert_eq!(terminal.outcome, PrintOutcome::Interrupted);
    assert!(attempt.started_at <= warm.observed_at && hot.observed_at < terminal.ended_at);
    Run {
        terminal,
        samples: [warm, hot],
    }
}

const ARCHIVE: Uuid = Uuid::from_u128(901);

fn outcome(terminal: TerminalPrint) -> Outcome {
    match terminal.outcome {
        PrintOutcome::Succeeded => Outcome::Succeeded,
        PrintOutcome::Failed => Outcome::Failed,
        PrintOutcome::Interrupted => Outcome::Interrupted,
    }
}

async fn restart_recorder(w: &Workshop, last: TerminalPrint) -> Recorder {
    let owner = w.reopen().await;
    let mut capture = owner
        .recorder(w.app.state.identity.clone(), NonZeroU16::MIN)
        .await
        .unwrap();
    let scope = last.attempt.binding;
    let consumer = Consumer {
        scope,
        requirements: vec![],
    };
    // The final idle poll closed this job. Resume after that commit, not
    // relative to the wall clock or the earlier job being recovered.
    let resume = last.ended_at + TimeDelta::seconds(1);
    capture
        .register(scope.series, vec![consumer], Phase::Idle, resume)
        .await
        .unwrap();
    capture
}

async fn recover(
    capture: &Recorder,
    terminal: TerminalPrint,
    location: LocationId,
) -> Option<Sealed> {
    let attempt = terminal.attempt;
    let policy = ArchivePolicy {
        location,
        outcomes: [Outcome::Interrupted].into(),
        pre_event: None,
        retention: None,
        max_records: 10.try_into().unwrap(),
    };
    let token = capture
        .provision(
            ARCHIVE,
            Attempt::Print {
                job: attempt.job,
                target: attempt.target,
            },
            attempt.started_at,
            &[attempt.binding],
            policy,
        )
        .unwrap();
    capture
        .seal(
            &token,
            terminal.record.map(Session::print),
            outcome(terminal),
            terminal.ended_at,
        )
        .await
        .unwrap()
}

async fn registry(root: &Path, database: Option<&test_support::Postgres>) -> LocalRegistry {
    let roots = [
        ("local".into(), root.join("objects")),
        ("cold".into(), root.join("cold")),
    ]
    .into();
    if let Some(db) = database {
        return LocalRegistry::postgres(db.pool.clone(), roots)
            .await
            .unwrap();
    }
    let pool = SqlitePool::connect_with(
        SqliteConnectOptions::new()
            .filename(root.join("registry.db"))
            .create_if_missing(true),
    )
    .await
    .unwrap();
    LocalRegistry::sqlite(pool, roots).await.unwrap()
}

async fn publish(
    w: &Workshop,
    storage: &LocalRegistry,
    cancelled: TerminalPrint,
    run: &Run,
    last: TerminalPrint,
) {
    let location = storage.register("local", "Archives").await.unwrap().id;
    assert_eq!(cancelled.record, None);
    let owner = PrintArchives::new(w.db.pool.clone());
    let identity = w.app.state.identity.as_ref();
    let (caller, _) = member(w).await;
    let access = owner.access(identity, ARCHIVE.into(), cancelled, "bed");
    let request = Request {
        archive: ARCHIVE.into(),
        series: cancelled.attempt.binding.series,
        range: TimeRange::new(cancelled.attempt.started_at, cancelled.ended_at).unwrap(),
    };
    assert_eq!(
        access.authorize(&caller, request).await,
        Err(IdentityError::Forbidden)
    );
    let capture = restart_recorder(w, last).await;
    assert!(recover(&capture, cancelled, location).await.is_none());
    let sealed = recover(&capture, run.terminal, location).await.unwrap();
    let (grant, access) = bind_owner(Uuid::from_u128(902).into());
    let port = storage.objects(access);
    let archives = w.owner.archives(&port, &grant);
    stage(&archives, &sealed).await;
    let linked = archives.finalize(ARCHIVE).await.unwrap();
    assert_eq!(linked.plan.outcome, Outcome::Interrupted);
    w.owner
        .expire_graph(run.terminal.attempt.binding.into(), GraphExpiry::Clear)
        .await
        .unwrap();
}

async fn stage(archives: &Archives<'_>, sealed: &Sealed) {
    archives.prepare(sealed.plan()).await.unwrap();
    for chunk in sealed.chunks() {
        archives.stage(chunk).await.unwrap();
    }
}

async fn admin(w: &Workshop) -> Caller {
    let cookie = common::admin_cookie(&w.db.host_pool, common::test_provider().id).await;
    let mut headers = HeaderMap::new();
    headers.insert("cookie", cookie.parse().unwrap());
    let (caller, _) = w
        .app
        .state
        .identity
        .verified_session(&headers)
        .await
        .unwrap()
        .unwrap();
    caller
}

async fn member(w: &Workshop) -> (Caller, Uuid) {
    let cookie = common::session_cookie(&w.db.host_pool, common::test_provider().id).await;
    let mut headers = HeaderMap::new();
    headers.insert("cookie", cookie.parse().unwrap());
    let (caller, profile) = w
        .app
        .state
        .identity
        .verified_session(&headers)
        .await
        .unwrap()
        .unwrap();
    (caller, profile.into())
}

fn limits() -> ReadLimits {
    ReadLimits {
        decoded_bytes: 1_048_576.try_into().unwrap(),
        timeout_ms: 10_000.try_into().unwrap(),
    }
}

async fn selection(
    owner: &PrintArchives,
    archives: &Archives<'_>,
    run: &Run,
) -> (TerminalPrint, ArchiveId) {
    let job = run.terminal.attempt.job;
    let terminal = owner.terminal(job, "bed").await.unwrap().unwrap();
    assert_eq!(terminal, run.terminal);
    let record = terminal.record.unwrap();
    assert_eq!(record.print, job);
    assert_eq!(record.threshold, RecordingThreshold::FirstFlow);
    assert!(run.samples[0].observed_at < record.recorded_at);
    let plan = archives
        .selection(Session::print(record))
        .await
        .unwrap()
        .unwrap();
    let archive = plan.frames[0].key.archive.into();
    assert_eq!(archive, ARCHIVE.into());
    (terminal, archive)
}

async fn verify(w: &Workshop, archives: &Archives<'_>, run: &Run, other: TerminalPrint) {
    let identity = w.app.state.identity.as_ref();
    let (caller, profile) = member(w).await;
    let owner = PrintArchives::new(w.db.pool.clone());
    let (terminal, archive) = selection(&owner, archives, run).await;
    let access = owner.access(identity, archive, terminal, "bed");
    let reader = archives.reader(ResourceOwner::Machines, identity, &access, limits());
    let range = TimeRange::new(terminal.attempt.started_at, terminal.ended_at).unwrap();
    let request = Request {
        archive,
        series: terminal.attempt.binding.series,
        range,
    };
    let expected = Slice {
        observations: run.samples.to_vec(),
        session_gaps: vec![Gap {
            over: range,
            reason: GapReason::Interrupted,
        }],
    };
    assert_eq!(reader.read(&caller, request).await, Ok(expected));
    refusals(&access, &caller, request).await;

    // A second, genuine recording on this channel is not this archive.
    let different = owner.access(identity, archive, other, "bed");
    let wrong = archives.reader(ResourceOwner::Machines, identity, &different, limits());
    let foreign = Request {
        range: TimeRange::new(other.attempt.started_at, other.ended_at).unwrap(),
        ..request
    };
    assert_eq!(wrong.read(&caller, foreign).await, Err(ReadError::Missing));

    sqlx::query("update profiles set suspended=true, access_version=access_version+1 where id=$1")
        .bind(profile)
        .execute(&w.db.host_pool)
        .await
        .unwrap();
    assert_eq!(
        access.authorize(&caller, request).await,
        Err(IdentityError::NotAdmitted)
    );
    assert_eq!(
        reader.read(&caller, request).await,
        Err(ReadError::Access(IdentityError::NotAdmitted))
    );
    let (fresh, _) = member(w).await;
    // Check both sides before changing the binding: a stale connection alone
    // would deny access, and could hide a missing tombstone or lost job.
    archives.expire(archive.into()).await.unwrap();
    assert_eq!(reader.read(&fresh, request).await, Err(ReadError::Expired));
    assert_eq!(
        owner.confirm(terminal.attempt, "bed").await.unwrap(),
        Some(terminal)
    );
    binding_loss(w, &access, &fresh, request).await;
}

async fn refusals(access: &dyn ArchiveAccess, caller: &Caller, request: Request) {
    let mut wrong = request.series;
    wrong.channel = Uuid::from_u128(99).into();
    let from = request.range.start();
    let until = request.range.end();
    let tick = TimeDelta::nanoseconds(1);
    for bad in [
        Request {
            archive: Uuid::from_u128(900).into(),
            ..request
        },
        Request {
            series: wrong,
            ..request
        },
        Request {
            range: TimeRange::new(from - tick, until).unwrap(),
            ..request
        },
        Request {
            range: TimeRange::new(from, until + tick).unwrap(),
            ..request
        },
    ] {
        assert_eq!(
            access.authorize(caller, bad).await,
            Err(IdentityError::Forbidden)
        );
    }
}

async fn binding_loss(w: &Workshop, access: &dyn ArchiveAccess, caller: &Caller, request: Request) {
    let pool = &w.db.pool;
    crate::machines_sql!(
        pool,
        sqlx::query("alter table printer_history_bindings rename to offline"),
        execute
    )
    .unwrap();
    assert_eq!(
        access.authorize(caller, request).await,
        Err(IdentityError::Unavailable)
    );
    crate::machines_sql!(
        pool,
        sqlx::query("alter table offline rename to printer_history_bindings"),
        execute
    )
    .unwrap();
    let restored = access.authorize(caller, request).await.unwrap();
    assert_eq!(restored.binding.from, request.range.start());
    assert_eq!(restored.binding.until, Some(request.range.end()));
    crate::machines_sql!(
        pool,
        sqlx::query("update printers set connection_revision=$1").bind(Uuid::from_u128(900)),
        execute
    )
    .unwrap();
    assert_eq!(
        access.authorize(caller, request).await,
        Err(IdentityError::Forbidden)
    );
}

#[tokio::test]
async fn only_the_qualified_external_job_reopens_its_own_capture_after_restart() {
    let mut w = Workshop::archiving().await;
    let (device, report) = watch::channel(("standby", 0.0, 25.0));
    let address = common::serve_fake(printer(report)).await;
    let id = Uuid::parse_str(&add(&w.app, &address).await).unwrap();
    let cancelled = run(&w, &device, id.into(), 0.0).await;
    w.app.state.printer.sessions().stop(id);
    w.restart().await;
    let qualified = run(&w, &device, id.into(), 1.0).await;
    let other = run(&w, &device, id.into(), 2.0).await;
    w.app.state.printer.sessions().stop(id);
    assert_ne!(qualified.terminal.attempt.job, other.terminal.attempt.job);
    let dir = tempfile::tempdir().unwrap();
    let root = tokio::fs::canonicalize(dir.path()).await.unwrap();
    tokio::fs::create_dir(root.join("objects")).await.unwrap();
    let database = match w.db.pool.engine() {
        Engine::Postgres => Some(test_support::postgres().await),
        Engine::Sqlite => None,
    };
    let storage = registry(&root, database.as_ref()).await;
    publish(&w, &storage, cancelled.terminal, &qualified, other.terminal).await;
    drop(storage);

    let storage = registry(&root, database.as_ref()).await;
    let owner = w.reopen().await;
    let (grant, access) = bind_owner(Uuid::from_u128(902).into());
    let port = storage.objects(access);
    let archives = owner.archives(&port, &grant);
    verify(&w, &archives, &qualified, other.terminal).await;
}
