use super::*;
use crate::{
    database::{Engine, Transaction, query_pool, query_tx},
    printers::{jobs::Jobs as Recorder, status::PrinterStatus},
    test_database::Database,
};
use chrono::{DateTime, TimeDelta};
use prism3d_contracts::{
    automations_v1::{
        Destination, DestinationId, DestinationRevision, Outcome, Place, Revision, RuleId,
    },
    host::automation_access_v1::GrantRevision,
    machines::automation_jobs_v1::bind,
};
use sea_query::{Expr, ExprTrait, Query};
use sqlx::migrate::{MigrateError, Migrator};
use std::num::NonZeroU64;

const MACHINE: Uuid = Uuid::from_u128(1);
const BINDING: Uuid = Uuid::from_u128(2);
const JOB: Uuid = Uuid::from_u128(3);

fn status() -> Status {
    Status {
        id: RuleId(Uuid::from_u128(4)),
        revision: Revision(Uuid::from_u128(5)),
        rule: Rule {
            condition: None,
            trigger: Trigger::Job {
                machine: Machine(MACHINE),
                outcome: None,
            },
            mode: Mode::Enabled,
            notify: Destination {
                id: DestinationId(Uuid::from_u128(6)),
                revision: DestinationRevision(Uuid::from_u128(7)),
            },
        },
        problem: None,
        deadline: None,
    }
}

fn admin() -> AdminHold {
    AdminHold::from_guard(
        Profile(Uuid::from_u128(8)),
        GrantRevision(Uuid::from_u128(9)),
        (),
    )
}

fn run(status: Status) -> RunHold {
    let saved = admin().record(status.id, status.revision);
    RunHold::verify(status, saved, GrantRevision(Uuid::from_u128(9)), ()).unwrap()
}

struct Fixture {
    db: Database,
    sessions: Sessions,
    jobs: AutomationJobs,
    grant: Grant,
}

impl Fixture {
    async fn new() -> Self {
        let db = Database::new().await;
        let printer = Query::insert()
            .into_table("printers")
            .columns(["id", "connection_revision", "name", "address"])
            .values_panic([
                MACHINE.into(),
                BINDING.into(),
                "Fixture".into(),
                "fixture.invalid".into(),
            ])
            .take();
        query_pool!(&db.pool, printer, query_with, execute).unwrap();
        Self::open(db).await
    }

    async fn open(db: Database) -> Self {
        let query = Query::select()
            .columns(["source", "generation"])
            .from("machines_print_stream")
            .take();
        let (source, generation): (Uuid, Uuid) =
            query_pool!(&db.pool, query, query_as_with, fetch_one).unwrap();
        let verified = History {
            source: source.into(),
            generation: generation.into(),
        };
        let sessions = Sessions::default();
        sessions.synthetic_observer(MACHINE, BINDING);
        let (grant, verifier) = bind();
        let window = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::new(32).unwrap()).unwrap();
        let jobs = AutomationJobs::new(db.pool.clone(), &sessions, verifier, verified, window);
        Self {
            db,
            sessions,
            jobs,
            grant,
        }
    }

    async fn feed(&self) -> Box<dyn Feed> {
        self.jobs
            .execution(&self.grant, &run(status()))
            .await
            .unwrap()
            .unwrap()
    }

    async fn record(&self, job: Uuid) {
        let mut tx = self.db.pool.begin().await.unwrap();
        record(&mut tx, job).await;
        tx.commit().await.unwrap();
    }
}

async fn record(tx: &mut Transaction<'_>, job: Uuid) {
    let opening = Query::insert()
        .into_table("jobs")
        .columns(["id", "observed_printer_id", "observed_binding", "ended_at"])
        .values_panic([job.into(), MACHINE.into(), BINDING.into(), tx.now()])
        .take();
    query_tx!(tx, opening, query_with, execute).unwrap();
    let end = Query::insert()
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"])
        .values_panic([
            Uuid::new_v4().into(),
            job.into(),
            "finished".into(),
            tx.now(),
        ])
        .take();
    query_tx!(tx, end, query_with, execute).unwrap();
}

#[tokio::test]
async fn real_job_commits_wake_once_and_report_outcomes_even_below_the_print_threshold() {
    let f = Fixture::new().await;
    let mut wakes = f.jobs.subscribe(&f.grant).unwrap();
    let mut recorder = Recorder::new(MACHINE);
    recorder.wakes = Some(f.sessions.job_feeds.wakes.clone());
    let mut cursor = f.feed().await.tail();
    assert_eq!(cursor.position, 0);
    for (native, end, outcome) in [
        ("a", "cancelled", Outcome::Stopped),
        ("b", "error", Outcome::Failed),
        ("c", "complete", Outcome::Finished),
    ] {
        let mut poll = PrinterStatus::unavailable();
        poll.state = "connected".into();
        poll.job_id = Some(native.into());
        poll.job_name = Some("sensitive.gcode".into());
        poll.job_state = Some("printing".into());
        recorder.observe(&f.db.pool, &poll).await.unwrap();
        assert!(!wakes.has_changed().unwrap());
        assert_eq!(f.feed().await.tail(), cursor);
        poll.job_state = Some(end.into());
        recorder.observe(&f.db.pool, &poll).await.unwrap();
        assert!(wakes.has_changed().unwrap());
        wakes.borrow_and_update();
        recorder.observe(&f.db.pool, &poll).await.unwrap();
        assert!(!wakes.has_changed().unwrap());
        let feed = f.feed().await;
        let fact = feed.next(cursor).await.unwrap().unwrap();
        assert_eq!(fact.position, cursor.position + 1);
        assert_eq!(fact.outcome, outcome);
        assert_eq!(fact.revision.get(), 1);
        assert_eq!(feed.next(cursor).await.unwrap(), Some(fact));
        cursor.position += 1;
        assert_eq!(feed.tail(), cursor);
        assert_eq!(feed.next(cursor).await.unwrap(), None);
    }
}

#[tokio::test]
async fn reference_only_registration_checks_the_grant_and_cannot_open_a_feed() {
    let (grant, verifier) = bind();
    let jobs = AutomationJobs::references_only(verifier);
    let (foreign, _) = bind();
    let hold = admin();
    assert_eq!(
        jobs.administer(&foreign, &hold).err(),
        Some(ReadError::Forbidden)
    );
    let admitted = jobs.administer(&grant, &hold).unwrap();
    assert_eq!(admitted.visible(status().rule), Ok(()));
    assert_eq!(jobs.subscribe(&grant).err(), Some(ReadError::Unavailable));
    assert_eq!(
        admitted.input(status()).await.err(),
        Some(ReadError::Unavailable)
    );
    assert_eq!(
        jobs.execution(&grant, &run(status())).await.err(),
        Some(ReadError::Unavailable)
    );
}

#[tokio::test]
async fn only_the_registered_hold_and_exact_enablement_can_read_the_binding() {
    let f = Fixture::new().await;
    let (foreign, _) = bind();
    let admin = admin();
    assert!(matches!(
        f.jobs.administer(&foreign, &admin),
        Err(ReadError::Forbidden)
    ));
    assert!(matches!(
        f.jobs.subscribe(&foreign),
        Err(ReadError::Forbidden)
    ));
    assert!(matches!(
        f.jobs.execution(&foreign, &run(status())).await,
        Err(ReadError::Forbidden)
    ));
    let invalid = AdminHold::from_guard(Profile(Uuid::nil()), GrantRevision(Uuid::new_v4()), ());
    assert!(matches!(
        f.jobs.administer(&f.grant, &invalid),
        Err(ReadError::Forbidden)
    ));
    let admitted = f.jobs.administer(&f.grant, &admin).unwrap();
    let mut other = status();
    other.rule.trigger = Trigger::DryingCompleted {
        place: Place(MACHINE),
    };
    assert_eq!(admitted.visible(other.rule), Err(ReadError::Forbidden));
    assert!(matches!(
        f.jobs.execution(&f.grant, &run(other)).await,
        Err(ReadError::Forbidden)
    ));
    let mut edited = status();
    edited.revision = Revision(Uuid::from_u128(10));
    let fresh = admitted.input(edited).await.unwrap().unwrap();
    let original = f.feed().await;
    assert_eq!(
        fresh.next(original.tail()).await,
        Err(ReadError::DifferentHistory)
    );
    edited.rule.mode = Mode::Disabled;
    assert!(matches!(
        admitted.input(edited).await,
        Err(ReadError::Forbidden)
    ));
    edited = status();
    edited.rule.trigger = Trigger::Job {
        machine: Machine(Uuid::from_u128(99)),
        outcome: None,
    };
    assert!(admitted.input(edited).await.unwrap().is_none());
}

#[tokio::test]
async fn a_queued_replacement_excludes_new_rules_without_blocking_another_reader_or_controls() {
    let f = Fixture::new().await;
    let first = f.feed().await;
    let second = f.feed().await;
    let mut edit = Box::pin(f.sessions.rebinding(MACHINE));
    assert!(futures::poll!(&mut edit).is_pending());
    drop(first);
    assert!(futures::poll!(&mut edit).is_pending());
    assert!(matches!(
        f.jobs.execution(&f.grant, &run(status())).await,
        Err(ReadError::Unavailable)
    ));
    drop(f.sessions.configuration().try_lock().unwrap());
    drop(f.sessions.history_fence(MACHINE).await);
    drop(second);
    drop(edit.await);
    f.record(JOB).await;
    assert_eq!(f.feed().await.tail().position, 1);
}

#[tokio::test]
async fn a_live_page_cannot_follow_an_out_of_band_replacement_or_outgrow_its_tail() {
    let f = Fixture::new().await;
    let feed = f.feed().await;
    let origin = feed.tail();
    f.record(JOB).await;
    assert_eq!(feed.next(origin).await, Ok(None));
    f.sessions.stop(MACHINE);
    assert_eq!(feed.next(origin).await, Err(ReadError::Unavailable));
    f.sessions.synthetic_observer(MACHINE, BINDING);
    assert_eq!(
        feed.next(Cursor {
            position: 1,
            ..origin
        })
        .await,
        Err(ReadError::InvalidHistory)
    );
    let next_binding = Uuid::new_v4();
    let replace = Query::update()
        .table("printers")
        .value("connection_revision", next_binding)
        .take();
    query_pool!(&f.db.pool, replace, query_with, execute).unwrap();
    assert_eq!(feed.next(origin).await, Err(ReadError::DifferentHistory));
    f.sessions.synthetic_observer(MACHINE, next_binding);
    assert_ne!(f.feed().await.tail().history, origin.history);
}

#[tokio::test]
async fn batched_events_keep_one_original_and_append_corrections_instead_of_editing_it() {
    let f = Fixture::new().await;
    let pool = &f.db.pool;
    let origin = f.feed().await.tail();
    let job = Query::insert()
        .into_table("jobs")
        .columns(["id", "observed_printer_id", "observed_binding"])
        .values_panic([JOB.into(), MACHINE.into(), BINDING.into()])
        .take();
    query_pool!(pool, job, query_with, execute).unwrap();
    let mut batch = Query::insert();
    batch
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"]);
    for kind in ["failed", "failed", "finished"] {
        batch.values_panic([
            Uuid::new_v4().into(),
            JOB.into(),
            kind.into(),
            DateTime::UNIX_EPOCH.into(),
        ]);
    }
    query_pool!(pool, batch, query_with, execute).unwrap();
    let edit = Query::update()
        .table("job_events")
        .value("kind", "stopped")
        .take();
    assert!(matches!(
        query_pool!(pool, edit, query_with, execute),
        Err(sqlx::Error::Database(_))
    ));
    let feed = f.feed().await;
    assert_eq!(feed.tail().position, 2);
    let first = feed.next(origin).await.unwrap().unwrap();
    assert_eq!((first.outcome, first.revision.get()), (Outcome::Failed, 1));
    let last = feed
        .next(Cursor {
            position: 1,
            ..origin
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!((last.outcome, last.revision.get()), (Outcome::Finished, 2));
    assert_eq!(first.job, last.job);
}

#[tokio::test]
async fn abandoned_positions_are_not_visible_and_rollback_leaves_no_hole() {
    let f = Fixture::new().await;
    let feed = f.feed().await;
    let origin = feed.tail();
    let mut tx = f.db.pool.begin().await.unwrap();
    record(&mut tx, JOB).await;
    let committed = Uuid::from_u128(20);
    let mut second = Box::pin(f.record(committed));
    assert!(futures::poll!(&mut second).is_pending());
    assert_eq!(feed.next(origin).await.unwrap(), None);
    tx.rollback().await.unwrap();
    second.await;
    let next = f.feed().await;
    assert_eq!(next.tail().position, 1);
    assert_eq!(
        next.next(origin).await.unwrap().unwrap().job,
        committed.into()
    );
}

#[tokio::test]
async fn expired_corrupt_or_divergent_history_never_looks_like_a_verified_tail() {
    let f = Fixture::new().await;
    let pool = &f.db.pool;
    let origin = f.feed().await.tail();
    f.record(JOB).await;
    let current = f.feed().await;
    let tail = current.tail();
    let advance = Query::update()
        .table("machine_job_streams")
        .value("floor", 1)
        .take();
    query_pool!(pool, advance, query_with, execute).unwrap();
    assert_eq!(current.next(origin).await, Err(ReadError::CursorExpired));
    assert_eq!(current.next(tail).await, Ok(None));
    assert_eq!(
        current
            .next(Cursor {
                position: 2,
                ..tail
            })
            .await,
        Err(ReadError::InvalidHistory)
    );
    f.record(Uuid::from_u128(21)).await;
    let corrupt = Query::update()
        .table("machine_job_changes")
        .value("version", 2)
        .take();
    query_pool!(pool, corrupt, query_with, execute).unwrap();
    assert!(matches!(
        f.jobs.execution(&f.grant, &run(status())).await,
        Err(ReadError::UnsupportedRecordVersion(2))
    ));
    let remove = Query::delete()
        .from_table("machine_job_changes")
        .and_where(Expr::col("position").eq(2))
        .take();
    query_pool!(pool, remove, query_with, execute).unwrap();
    assert!(matches!(
        f.jobs.execution(&f.grant, &run(status())).await,
        Err(ReadError::InvalidHistory)
    ));
    let rotate = Query::update()
        .table("machines_print_stream")
        .value("generation", Uuid::new_v4())
        .take();
    query_pool!(pool, rotate, query_with, execute).unwrap();
    assert_eq!(current.next(tail).await, Err(ReadError::DifferentHistory));
    pool.close().await;
    assert_eq!(current.next(tail).await, Err(ReadError::Unavailable));
}

#[tokio::test]
async fn migration_ten_does_not_replay_a_legacy_terminal_as_an_original() {
    let db = Database::before_migrations().await;
    let history = match db.pool.engine() {
        Engine::Postgres => sqlx::migrate!("./migrations/postgres"),
        Engine::Sqlite => sqlx::migrate!("./migrations/sqlite"),
    };
    let previous = Migrator::with_migrations(history.iter().take(9).cloned().collect());
    match &db.pool {
        Pool::Postgres(pool) => previous.run(pool).await,
        Pool::Sqlite(pool) => previous.run(pool).await,
    }
    .unwrap();
    let mut tx = db.pool.begin().await.unwrap();
    record(&mut tx, JOB).await;
    tx.commit().await.unwrap();
    db.pool.migrate().await.unwrap();
    let result = match &db.pool {
        Pool::Postgres(pool) => {
            let mut old = pool.acquire().await.unwrap();
            old.close_on_drop();
            previous.run(&mut *old).await
        }
        Pool::Sqlite(pool) => previous.run(pool).await,
    };
    assert!(matches!(result, Err(MigrateError::VersionMissing(10))));
    db.pool.migrate().await.unwrap();
    let correction = Query::insert()
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"])
        .values_panic([
            Uuid::new_v4().into(),
            JOB.into(),
            "failed".into(),
            DateTime::UNIX_EPOCH.into(),
        ])
        .take();
    query_pool!(&db.pool, correction, query_with, execute).unwrap();
    let read = Query::select()
        .columns(["position", "revision"])
        .from("machine_job_changes")
        .take();
    let actual: Vec<(i64, i64)> = query_pool!(&db.pool, read, query_as_with, fetch_all).unwrap();
    assert_eq!(actual, [(1, 2)]);
}
