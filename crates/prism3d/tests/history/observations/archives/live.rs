//! Keep the real Machines poller alive through sealing. Only the fixture
//! device decides when to answer the next query; no synthetic delivery proof.

use std::sync::Arc;

use prism3d_observations::{LivePrint, PrintStart};
use tokio::sync::{Mutex, mpsc};

use super::*;

async fn send(device: &mpsc::Sender<Report>, report: Report) {
    tokio::time::timeout(WAIT, device.send(report))
        .await
        .expect("the printer kept polling")
        .unwrap();
}

async fn connect(w: &Workshop) -> (MachineId, mpsc::Sender<Report>) {
    let (device, reports) = mpsc::channel(1);
    let reports = Arc::new(Mutex::new(reports));
    let printer = printer_with(move || {
        let reports = reports.clone();
        async move {
            reports
                .lock()
                .await
                .recv()
                .await
                .unwrap_or(("standby", 0.0, 25.0))
        }
    });
    let address = common::serve_fake(printer).await;
    send(&device, ("standby", 0.0, 25.0)).await;
    let id = Uuid::parse_str(&add(&w.app, &address).await).unwrap();
    (id.into(), device)
}

async fn provision(
    w: &Workshop,
    location: LocationId,
    archive: Uuid,
    attempt: PrintAttempt,
    opening: Observation,
) -> LivePrint {
    // The task can attest delivery from its opening poll, not an arbitrary
    // duration before it. A tied timestamp needs no pre-event prefix.
    let prefix = attempt.started_at - opening.observed_at;
    let start = PrintStart {
        archive,
        job: attempt.job,
        target: attempt.target,
        start: attempt.started_at,
        scopes: &[attempt.binding],
        policy: ArchivePolicy {
            location,
            outcomes: [Outcome::Succeeded, Outcome::Interrupted].into(),
            pre_event: (prefix > TimeDelta::zero()).then_some(prefix),
            retention: None,
            max_records: 10.try_into().unwrap(),
        },
    };
    w.history
        .provision_print(w.app.state.printer.sessions(), start)
        .await
        .unwrap()
}

struct LiveRun {
    evidence: Run,
    opening: Observation,
    sealed: Option<Sealed>,
}

async fn observe(
    w: &Workshop,
    location: LocationId,
    machine: MachineId,
    device: &mpsc::Sender<Report>,
    archive: Uuid,
    flow: f64,
) -> LiveRun {
    let machines = PrintArchives::new(w.db.pool.clone());
    send(device, ("printing", 0.0, 42.0)).await;
    let attempt = wait(async || machines.active(machine, "bed").await.unwrap()).await;
    let opening = measured(w, attempt, 42.0).await;
    let live = provision(w, location, archive, attempt, opening).await;
    send(device, ("printing", 0.0, 51.25)).await;
    let warm = measured(w, attempt, 51.25).await;
    send(device, ("printing", flow, 63.5)).await;
    let hot = measured(w, attempt, 63.5).await;
    let state = if flow > 0.0 { "complete" } else { "cancelled" };
    send(device, (state, flow, 40.0)).await;
    let terminal = wait(async || machines.confirm(attempt, "bed").await.unwrap()).await;
    // Do not wait for the idle graph point. The live adapter must settle
    // whatever Machines accepted before committing this exact close.
    let sealed = w
        .history
        .seal_print(
            w.app.state.printer.sessions(),
            &live,
            terminal.record,
            outcome(terminal),
            terminal.ended_at,
        )
        .await
        .unwrap();
    LiveRun {
        evidence: Run {
            terminal,
            samples: [warm, hot],
        },
        opening,
        sealed,
    }
}

async fn prune_graph(w: &Workshop, attempt: PrintAttempt, last: Observation) {
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let graph = w.owner.reader(access);
    let grant = issuer.issue(attempt.binding, ReadPurpose::History).unwrap();
    assert_eq!(graph.latest(&grant).await.unwrap().observation, Some(last));
    // Prune through the idle poll without retiring the live binding.
    let cutoff = last.observed_at + TimeDelta::nanoseconds(1);
    w.owner
        .expire_graph(attempt.binding.into(), GraphExpiry::Before(cutoff))
        .await
        .unwrap();
    assert_eq!(graph.latest(&grant).await.unwrap().observation, None);
}

async fn check_live_read(w: &Workshop, archives: &Archives<'_>, run: &Run, opening: Observation) {
    let owner = PrintArchives::new(w.db.pool.clone());
    let (terminal, archive) = selection(&owner, archives, run).await;
    let identity = w.app.state.identity.as_ref();
    let access = owner.access(identity, archive, terminal, "bed");
    let reader = archives.reader(ResourceOwner::Machines, identity, &access, limits());
    let (caller, _) = member(w).await;
    let range = TimeRange::new(terminal.attempt.started_at, terminal.ended_at).unwrap();
    let request = Request {
        archive,
        series: terminal.attempt.binding.series,
        range,
    };
    let slice = reader.read(&caller, request).await.unwrap();
    // The device reports opening before the job commit. If clocks tie at
    // the start, that sample is in scope, otherwise it is prefix-only.
    let expected: Vec<_> = [opening, run.samples[0], run.samples[1]]
        .into_iter()
        .filter(|row| row.observed_at >= range.start())
        .collect();
    assert_eq!(slice.observations, expected);
    // The last idle poll disables archive capture before the terminal
    // database transaction. It is a coverage boundary, not an outage.
    let idle = measured(w, terminal.attempt, 40.0).await;
    let expected: Vec<_> = TimeRange::new(idle.observed_at, range.end())
        .into_iter()
        .map(|over| Gap {
            over,
            reason: GapReason::Disabled,
        })
        .collect();
    assert_eq!(slice.session_gaps, expected);
    prune_graph(w, terminal.attempt, idle).await;
    assert_eq!(reader.read(&caller, request).await, Ok(slice));
    let earlier = TimeRange::new(range.start() - TimeDelta::nanoseconds(1), range.end()).unwrap();
    assert_eq!(
        reader
            .read(
                &caller,
                Request {
                    range: earlier,
                    ..request
                }
            )
            .await,
        Err(ReadError::Access(IdentityError::Forbidden))
    );
}

#[tokio::test]
async fn only_a_qualified_live_print_publishes_and_reopens_after_graph_pruning() {
    let w = Workshop::archiving().await;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().canonicalize().unwrap();
    tokio::fs::create_dir(path.join("objects")).await.unwrap();
    let database = match w.db.pool.engine() {
        Engine::Postgres => Some(test_support::postgres().await),
        Engine::Sqlite => None,
    };
    let storage = registry(&path, database.as_ref()).await;
    let location = storage.register("local", "Archives").await.unwrap().id;
    let (grant, access) = bind_owner(Uuid::from_u128(902).into());
    let port = storage.objects(access);
    let archives = w.owner.archives(&port, &grant);
    let (machine, device) = connect(&w).await;
    let cancelled = observe(&w, location, machine, &device, Uuid::from_u128(900), 0.0).await;
    assert_eq!(cancelled.evidence.terminal.record, None);
    assert!(cancelled.sealed.is_none());
    let LiveRun {
        evidence: run,
        opening,
        sealed,
    } = observe(&w, location, machine, &device, ARCHIVE, 1.0).await;
    assert_ne!(
        cancelled.evidence.terminal.attempt.job,
        run.terminal.attempt.job
    );
    assert_eq!(run.terminal.outcome, PrintOutcome::Succeeded);
    let sealed = sealed.unwrap();
    archives.prepare(sealed.plan()).await.unwrap();
    for chunk in sealed.chunks() {
        archives.stage(chunk).await.unwrap();
    }
    let linked = archives.finalize(ARCHIVE).await.unwrap();
    let mut stored = Vec::new();
    for frame in linked.plan.frames {
        stored.extend(archives.read(ARCHIVE, frame.key.ordinal).await.unwrap());
    }
    assert_eq!(stored, [opening, run.samples[0], run.samples[1]]);
    check_live_read(&w, &archives, &run, opening).await;
    w.app.state.printer.sessions().stop(machine.into());
}
