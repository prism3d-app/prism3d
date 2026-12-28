use std::num::NonZeroU64;

use chrono::{DateTime, TimeDelta, Utc};
use filament_service::{Database, completions::Feed, inventory::fence_divergent_restore};
use prism3d_contracts::{
    automations_v1::{
        Destination, DestinationId, DestinationRevision, Machine, Mode, Place, Revision, Rule,
        RuleId, Status, Trigger,
    },
    filament::completions_v1::{self, Completion, Completions, Cursor, Error, Grant, Replay},
    host::automation_access_v1::{AdminHold, GrantRevision, Profile, RunHold},
    recovery_v1::RecoveryWindow,
};
use reqwest::Method;
use uuid::Uuid;

use crate::{
    owner_sql,
    support::{self, OwnerDatabase},
};

const FIRST: Uuid = Uuid::from_u128(11);
const SECOND: Uuid = Uuid::from_u128(12);
const VERSION: GrantRevision = GrantRevision(Uuid::from_u128(13));

pub(super) fn status(place: Uuid) -> Status {
    Status {
        id: RuleId(Uuid::from_u128(101)),
        revision: Revision(Uuid::from_u128(102)),
        rule: Rule {
            condition: None,
            trigger: Trigger::DryingCompleted {
                place: Place(place),
            },
            mode: Mode::Enabled,
            notify: Destination {
                id: DestinationId(Uuid::from_u128(103)),
                revision: DestinationRevision(Uuid::from_u128(104)),
            },
        },
        deadline: None,
        problem: None,
    }
}

fn admin() -> AdminHold {
    AdminHold::from_guard(Profile(Uuid::from_u128(14)), VERSION, ())
}

pub(super) fn run(status: Status) -> RunHold {
    let saved = admin().record(status.id, status.revision);
    RunHold::verify(status, saved, VERSION, ()).unwrap()
}

pub(super) fn bind(db: &Database) -> (Feed, Grant) {
    let (grant, verifier) = completions_v1::bind();
    (Feed::new(db.clone(), verifier), grant)
}

async fn setup() -> (OwnerDatabase, Uuid) {
    let db = OwnerDatabase::fresh().await;
    db.pool.migrate().await.unwrap();
    let place = add(&db.pool, "DRY").await;
    (db, place)
}

async fn add(db: &Database, code: &str) -> Uuid {
    let id = Uuid::new_v4();
    owner_sql!(
        db,
        sqlx::query("insert into places (id,kind,name,code) values ($1,'dryer','Test',$2)")
            .bind(id)
            .bind(code),
        execute
    )
    .unwrap();
    id
}

async fn complete(db: &Database, place: Uuid, session: Uuid) {
    owner_sql!(
        db,
        sqlx::query(
            "insert into dryer_sessions (id,place_id,started_at,ended_at,detected_start,reason)
         values ($1,$2,'2026-01-01T00:00:00.000000Z','2026-01-01T00:30:00.000000Z',
                '2026-01-01T00:00:00.000000Z','unassigned')"
        )
        .bind(session)
        .bind(place),
        execute
    )
    .unwrap();
}

async fn correct(db: &Database, session: Uuid) {
    owner_sql!(
        db,
        sqlx::query(
            "update dryer_sessions set ended_at='2026-01-01T00:15:00.000000Z', corrected=true,
         revision=$2, reason=null where id=$1"
        )
        .bind(session)
        .bind(Uuid::new_v4()),
        execute
    )
    .unwrap();
}

fn event(session: Uuid, position: u64, revision: u64, time: &str) -> Option<Completion> {
    Some(Completion {
        session: session.into(),
        revision: NonZeroU64::new(revision).unwrap(),
        ended_at: time.parse::<DateTime<Utc>>().unwrap(),
        position: NonZeroU64::new(position).unwrap(),
    })
}

pub(super) async fn open(feed: &Feed, grant: &Grant, hold: &RunHold) -> Box<dyn Replay> {
    feed.execution(grant, hold).await.unwrap()
}

#[tokio::test]
async fn rollback_and_other_dryers_never_allocate_positions_and_replay_survives_restart() {
    let (mut db, place) = setup().await;
    let hold = run(status(place));
    let before = {
        let (feed, grant) = bind(&db.pool);
        let lease = open(&feed, &grant, &hold).await;
        let start = lease.tail();
        assert_eq!(start.position, 0);
        assert_eq!(lease.next(start).await, Ok(None));
        owner_sql!(&db.pool, |pool| {
            let mut tx = pool.begin().await.unwrap();
            sqlx::query(
                "insert into dryer_sessions (id,place_id,started_at,ended_at,detected_start)
                 values ($1,$2,'2026-01-01T00:00:00Z','2026-01-01T00:20:00Z','2026-01-01T00:00:00Z')"
            ).bind(FIRST).bind(place).execute(&mut *tx).await.unwrap();
            tx.rollback().await.unwrap();
        });
        complete(&db.pool, add(&db.pool, "WET").await, SECOND).await;
        complete(&db.pool, place, FIRST).await;
        owner_sql!(
            &db.pool,
            sqlx::query("update dryer_sessions set ended_at=ended_at, revision=revision"),
            execute
        )
        .unwrap();
        correct(&db.pool, FIRST).await;
        start
    };
    db.reopen().await;
    let (feed, grant) = bind(&db.pool);
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease.tail(),
        Cursor {
            position: 2,
            ..before
        }
    );
    let original = event(FIRST, 1, 1, "2026-01-01T00:30:00Z");
    assert_eq!(lease.next(before).await, Ok(original));
    assert_eq!(lease.next(before).await, Ok(original));
    assert_eq!(
        lease
            .next(Cursor {
                position: 1,
                ..before
            })
            .await,
        Ok(event(FIRST, 2, 2, "2026-01-01T00:15:00Z"))
    );
    assert_eq!(lease.next(lease.tail()).await, Ok(None));
}

#[tokio::test]
async fn two_writers_commit_distinct_contiguous_positions_despite_equal_end_times() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    let start = open(&feed, &grant, &hold).await.tail();
    tokio::join!(
        complete(&db.pool, place, FIRST),
        complete(&db.pool, place, SECOND)
    );
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(lease.tail().position, 2);
    let first = lease.next(start).await.unwrap().unwrap();
    let second = lease
        .next(Cursor {
            position: 1,
            ..start
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!((first.position.get(), second.position.get()), (1, 2));
    let mut sessions = [Uuid::from(first.session), Uuid::from(second.session)];
    sessions.sort();
    assert_eq!(sessions, [FIRST, SECOND]);
}

#[tokio::test]
async fn a_broken_inventory_identity_or_missing_bounds_cannot_establish_an_activation_tail() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    owner_sql!(
        &db.pool,
        sqlx::query("update filament_inventory_history set generation=$1").bind(Uuid::nil()),
        execute
    )
    .unwrap();
    assert_eq!(
        feed.execution(&grant, &hold).await.err(),
        Some(Error::Divergent)
    );
    fence_divergent_restore(&db.pool).await.unwrap();
    owner_sql!(
        &db.pool,
        sqlx::query("delete from dryer_completion_streams"),
        execute
    )
    .unwrap();
    assert_eq!(feed.execution(&grant, &hold).await.err(), Some(Error::Gap));
}

#[tokio::test]
async fn an_interruption_is_not_a_completion_until_review_records_an_end() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    owner_sql!(
        &db.pool,
        sqlx::query(
            "insert into dryer_sessions (id,place_id,started_at,detected_start,reason)
         values ($1,$2,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','interrupted')"
        )
        .bind(FIRST)
        .bind(place),
        execute
    )
    .unwrap();
    let start = open(&feed, &grant, &hold).await.tail();
    assert_eq!(start.position, 0);
    correct(&db.pool, FIRST).await;
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease.next(start).await,
        Ok(event(FIRST, 1, 1, "2026-01-01T00:15:00Z"))
    );
}

#[tokio::test]
async fn only_the_matching_registration_and_exact_enabled_rule_can_replay() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let (foreign, _) = completions_v1::bind();
    let request = admin();
    let mut rule = status(place);
    let hold = run(rule);
    assert_eq!(feed.admin(&foreign, &request).err(), Some(Error::Forbidden));
    assert_eq!(
        feed.execution(&foreign, &hold).await.err(),
        Some(Error::Forbidden)
    );
    let nil = AdminHold::from_guard(Profile(Uuid::nil()), VERSION, ());
    assert_eq!(feed.admin(&grant, &nil).err(), Some(Error::Forbidden));
    let denied = RunHold::verify(rule, nil.record(rule.id, rule.revision), VERSION, ()).unwrap();
    assert_eq!(
        feed.execution(&grant, &denied).await.err(),
        Some(Error::Forbidden)
    );
    let admin = feed.admin(&grant, &request).unwrap();
    assert_eq!(admin.open(status(SECOND)).await.err(), Some(Error::Missing));
    let lease = open(&feed, &grant, &hold).await;
    let other = add(&db.pool, "WET").await;
    for changed in [
        status(other),
        Status {
            id: RuleId(FIRST),
            ..rule
        },
        Status {
            revision: Revision(SECOND),
            ..rule
        },
    ] {
        let foreign = admin.open(changed).await.unwrap().tail();
        assert_eq!(lease.next(foreign).await, Err(Error::Divergent));
    }
    rule.rule.mode = Mode::Disabled;
    assert_eq!(admin.open(rule).await.err(), Some(Error::Forbidden));
    rule.rule.mode = Mode::Enabled;
    rule.rule.trigger = Trigger::Job {
        machine: Machine(place),
        outcome: None,
    };
    assert_eq!(admin.visible(rule.rule), Err(Error::Forbidden));
    assert_eq!(
        feed.execution(&grant, &run(rule)).await.err(),
        Some(Error::Forbidden)
    );
}

#[tokio::test]
async fn reference_only_registration_checks_the_grant_and_cannot_open_a_feed() {
    let (grant, verifier) = completions_v1::bind();
    let feed = Feed::references_only(verifier);
    let (foreign, _) = completions_v1::bind();
    let hold = admin();
    assert_eq!(feed.admin(&foreign, &hold).err(), Some(Error::Forbidden));
    let admitted = feed.admin(&grant, &hold).unwrap();
    let saved = status(FIRST);
    assert_eq!(admitted.visible(saved.rule), Ok(()));
    assert_eq!(admitted.open(saved).await.err(), Some(Error::Unavailable));
    assert_eq!(
        feed.execution(&grant, &run(saved)).await.err(),
        Some(Error::Unavailable)
    );
    let policy = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap();
    assert!(matches!(
        feed.maintain_history(FIRST.into(), policy).await,
        Err(sqlx::Error::Protocol(_))
    ));
}

#[tokio::test]
async fn maintenance_requires_both_bounds_and_preserves_the_session_revision_basis() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    let start = open(&feed, &grant, &hold).await.tail();
    complete(&db.pool, place, FIRST).await;
    complete(&db.pool, place, SECOND).await;
    let policy = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap();
    feed.maintain_history(place.into(), policy).await.unwrap();
    feed.maintain_history(place.into(), policy).await.unwrap();
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease.next(start).await,
        Ok(event(FIRST, 1, 1, "2026-01-01T00:30:00Z"))
    );
    owner_sql!(
        &db.pool,
        sqlx::query("update dryer_completions set first_visible_at='2001-01-01T00:00:00.000000Z'"),
        execute
    )
    .unwrap();
    feed.maintain_history(place.into(), policy).await.unwrap();
    assert_eq!(lease.next(start).await, Err(Error::Expired));
    assert_eq!(
        lease
            .next(Cursor {
                position: 1,
                ..start
            })
            .await,
        Ok(event(SECOND, 2, 1, "2026-01-01T00:30:00Z"))
    );
    correct(&db.pool, FIRST).await;
    let after = open(&feed, &grant, &hold).await;
    assert_eq!(
        after.next(lease.tail()).await,
        Ok(event(FIRST, 3, 2, "2026-01-01T00:15:00Z"))
    );
}

#[tokio::test]
async fn postgres_pruning_between_the_bounds_and_record_reads_reports_expiry() {
    let (db, place) = setup().await;
    let Database::Postgres(pool) = &db.pool else {
        // SQLite's BEGIN IMMEDIATE excludes this interleaving.
        return;
    };
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    let start = open(&feed, &grant, &hold).await.tail();
    complete(&db.pool, place, FIRST).await;
    complete(&db.pool, place, SECOND).await;
    let lease = open(&feed, &grant, &hold).await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("lock table dryer_completions in access exclusive mode")
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut pending = lease.next(start);
    let pruning = async {
        // Wait for the record query, after READ COMMITTED observed floor 0.
        while !sqlx::query_scalar::<_, bool>(
            "select exists(select 1 from pg_locks where not granted and
             relation='dryer_completions'::regclass and pg_backend_pid() = any(pg_blocking_pids(pid)))"
        ).fetch_one(&mut *tx).await.unwrap() {
            tokio::task::yield_now().await;
        }
        sqlx::raw_sql(
            "delete from dryer_completions where position=1;
             update dryer_completion_streams set floor=1;",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::select! {
            () = pruning => {},
            result = &mut pending => panic!("read overtook the journal lock: {result:?}"),
        }
        assert_eq!(pending.await, Err(Error::Expired));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn maintenance_rejects_missing_and_noncontiguous_streams_without_advancing_the_floor() {
    let (db, place) = setup().await;
    let (feed, _) = bind(&db.pool);
    let policy = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap();
    assert!(matches!(
        feed.maintain_history(SECOND.into(), policy).await,
        Err(sqlx::Error::RowNotFound)
    ));
    feed.maintain_history(place.into(), policy).await.unwrap();
    complete(&db.pool, place, FIRST).await;
    owner_sql!(
        &db.pool,
        sqlx::query("update dryer_completions set position=2 where position=1"),
        execute
    )
    .unwrap();
    assert!(matches!(
        feed.maintain_history(place.into(), policy).await,
        Err(sqlx::Error::Protocol(_))
    ));
    owner_sql!(
        &db.pool,
        sqlx::query("alter table dryer_completions rename to unavailable"),
        execute
    )
    .unwrap();
    assert!(matches!(
        feed.maintain_history(place.into(), policy).await,
        Err(sqlx::Error::Database(_))
    ));
    let bounds: (i64, i64) = owner_sql!(
        &db.pool,
        sqlx::query_as("select floor,tail from dryer_completion_streams"),
        fetch_one
    )
    .unwrap();
    assert_eq!(bounds, (0, 1));
}

#[tokio::test]
async fn a_failed_floor_commit_cannot_lose_the_retained_prefix() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    let start = open(&feed, &grant, &hold).await.tail();
    complete(&db.pool, place, FIRST).await;
    complete(&db.pool, place, SECOND).await;
    owner_sql!(
        &db.pool,
        sqlx::query("update dryer_completions set first_visible_at='2001-01-01T00:00:00.000000Z'"),
        execute
    )
    .unwrap();
    // Force failure after deleting eligible rows but before committing the floor.
    owner_sql!(
        &db.pool,
        sqlx::query("alter table dryer_completion_streams add column frozen integer default 0 check (floor=frozen)"),
        execute
    )
    .unwrap();
    let policy = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap();
    assert!(matches!(
        feed.maintain_history(place.into(), policy).await,
        Err(sqlx::Error::Database(_))
    ));
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease.next(start).await,
        Ok(event(FIRST, 1, 1, "2026-01-01T00:30:00Z"))
    );
}

#[tokio::test]
async fn missing_or_unknown_records_and_a_rotated_or_unavailable_owner_are_not_empty() {
    let (db, place) = setup().await;
    let (feed, grant) = bind(&db.pool);
    let hold = run(status(place));
    let start = open(&feed, &grant, &hold).await.tail();
    complete(&db.pool, place, FIRST).await;
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease
            .next(Cursor {
                position: 2,
                ..start
            })
            .await,
        Err(Error::Divergent)
    );
    owner_sql!(
        &db.pool,
        sqlx::query("update dryer_completions set version=2"),
        execute
    )
    .unwrap();
    assert_eq!(lease.next(start).await, Err(Error::Gap));
    owner_sql!(
        &db.pool,
        sqlx::query("delete from dryer_completions"),
        execute
    )
    .unwrap();
    assert_eq!(lease.next(start).await, Err(Error::Gap));
    let policy = RecoveryWindow::new(TimeDelta::days(1), NonZeroU64::MIN).unwrap();
    assert!(matches!(
        feed.maintain_history(place.into(), policy).await,
        Err(sqlx::Error::Protocol(_))
    ));
    fence_divergent_restore(&db.pool).await.unwrap();
    assert_eq!(lease.next(start).await, Err(Error::Divergent));
    db.close().await;
    assert_eq!(lease.next(start).await, Err(Error::Unavailable));
}

#[tokio::test]
async fn a_scoped_lease_excludes_discard_and_place_removal_only_until_drop() {
    let service = support::service().await;
    let place = add(&service.pool, "DRY").await;
    let (feed, grant) = bind(&service.pool);
    let hold = run(status(place));
    complete(&service.pool, place, FIRST).await;
    let revision: Uuid = owner_sql!(
        &service.pool,
        sqlx::query_scalar("select revision from dryer_sessions where id=$1").bind(FIRST),
        fetch_one
    )
    .unwrap();
    let discard = format!("/api/filament/automatic-drying/DRY/{FIRST}?revision={revision}");
    let lease = open(&feed, &grant, &hold).await;
    let remove = async |path: &str| service.send(Method::DELETE, path, None).await.0;
    assert_eq!(remove(&discard).await, 409);
    drop(lease);
    assert_eq!(remove(&discard).await, 204);
    let lease = open(&feed, &grant, &hold).await;
    assert_eq!(
        lease
            .next(Cursor {
                position: 0,
                ..lease.tail()
            })
            .await,
        Err(Error::Gap)
    );
    assert_eq!(lease.next(lease.tail()).await, Ok(None));
    assert_eq!(remove("/api/filament/places/DRY").await, 409);
    drop(lease);
    assert_eq!(remove("/api/filament/places/DRY").await, 204);
    assert_eq!(
        feed.execution(&grant, &hold).await.err(),
        Some(Error::Missing)
    );
}
