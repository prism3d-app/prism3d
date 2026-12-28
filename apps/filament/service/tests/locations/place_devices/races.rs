use super::*;
use filament_service::{Database, DatabaseTransaction};
use prism3d_contracts::host::devices_v1::{Catalog, Endpoint, Operation, Provider, SourceHold};
use prism3d_host::HostPool;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use tokio::{
    sync::Notify,
    time::{Duration, timeout},
};

/// Pause between Devices' first owner check and its locked recheck. The
/// Host grant is live; only a local change can invalidate the assignment.
struct Pause {
    meter: Arc<Adapter>,
    waiting: Notify,
    resume: Notify,
}

impl Provider for Pause {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        self.meter.discover()
    }

    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        Box::pin(async move {
            self.waiting.notify_one();
            self.resume.notified().await;
            self.meter.hold(endpoint).await
        })
    }
}

#[tokio::test]
async fn a_role_relinked_during_source_acquisition_cannot_disclose_the_predecessor_sample() {
    let workshop = Workshop::new().await;
    let role = Capability::Power;
    let meter = Arc::new(Adapter::new(role));
    let row = bind(&workshop, &workshop.direct(meter.clone()), role).await;
    let pause = Arc::new(Pause {
        meter,
        waiting: Notify::new(),
        resume: Notify::new(),
    });
    let devices = workshop.direct(pause.clone());
    let (read, ()) = tokio::join!(devices.current(&workshop.member, dryer(), role), async {
        timeout(Duration::from_secs(5), pause.waiting.notified())
            .await
            .unwrap();
        // Simulate a divergent restore of the same channel and role.
        let changed = owner_sql!(
            &workshop.inventory.pool,
            sqlx::query("update place_channels set revision=$1 where revision=$2")
                .bind(Uuid::from_u128(44))
                .bind(Uuid::from(row.revision)),
            execute
        )
        .unwrap();
        assert_eq!(changed, 1);
        pause.resume.notify_one();
    });
    assert_eq!(read, Err(DeviceError::BindingChanged));
    assert!(pause.meter.sent().is_empty());
}

#[tokio::test]
async fn cancellation_before_the_owner_lock_abandons_the_edit_and_releases_the_grant() {
    let w = Workshop::new().await;
    let role = Capability::Power;
    let meter = Arc::new(Adapter::new(role));
    let devices = w.direct(meter.clone());
    let mut held = w.inventory.pool.begin().await.unwrap();
    if let DatabaseTransaction::Postgres(tx) = &mut held {
        sqlx::query("select id from places for update")
            .execute(&mut **tx)
            .await
            .unwrap();
    }
    let acquired = Arc::new(Notify::new());
    let ready = acquired.clone();
    meter.0.lock().unwrap().before_snapshot = Some(Box::new(move || ready.notify_one()));
    tokio::select! {
        () = acquired.notified() => (),
        result = devices.edit(&w.admin, create(role)) => panic!("premature edit: {result:?}"),
    }
    assert!(!meter.0.lock().unwrap().held);
    w.revoke().await;
    held.rollback().await.unwrap();
    assert_eq!(
        devices.current(&w.member, dryer(), role).await,
        Ok(PlaceReading::Unbound)
    );
    assert_eq!(
        devices.edit(&w.admin, create(role)).await,
        Err(DeviceError::Forbidden)
    );
}

#[tokio::test]
async fn a_failed_notice_rolls_back_both_sides_of_a_relink() {
    let w = Workshop::new().await;
    let role = Capability::Power;
    let devices = w.direct(Arc::new(Adapter::new(role)));
    let row = bind(&w, &devices, role).await;
    owner_sql!(
        &w.inventory.pool,
        sqlx::query("alter table filament_notices rename to missing_notices"),
        execute
    )
    .unwrap();
    let relink = BindingEdit {
        expected: Some(row.revision),
        ..create(role)
    };
    assert_eq!(
        devices.edit(&w.admin, relink).await,
        Err(DeviceError::Unavailable)
    );
    assert_eq!(
        devices.assignment(&w.admin, dryer(), role).await,
        Ok(Some(row))
    );
    owner_sql!(
        &w.inventory.pool,
        sqlx::query("alter table missing_notices rename to filament_notices"),
        execute
    )
    .unwrap();
    let retried = devices.edit(&w.admin, relink).await.unwrap();
    assert_eq!(retried.closed.unwrap().key(), row.key());
    assert_ne!(retried.opened.unwrap().revision, row.revision);
}

async fn assert_host_locked(pool: &HostPool) {
    match pool {
        HostPool::Postgres(pg) => {
            for query in [
                sqlx::query(
                    "select id from profiles where workshop_role='admin' for update nowait",
                ),
                sqlx::query("select id from passkeys where id=$1 for update nowait")
                    .bind(Uuid::from_u128(11)),
                sqlx::query("select source_id from home_assistant_connection for update nowait"),
            ] {
                let error = query.fetch_all(pg).await.unwrap_err();
                assert_eq!(error.as_database_error().unwrap().code().unwrap(), "55P03");
            }
        }
        HostPool::Sqlite(sqlite) => {
            let mut connection = sqlite.acquire().await.unwrap();
            sqlx::query("pragma busy_timeout=0")
                .execute(&mut *connection)
                .await
                .unwrap();
            let error = sqlx::query("delete from passkeys where id=$1")
                .bind(Uuid::from_u128(11))
                .execute(&mut *connection)
                .await
                .unwrap_err();
            assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");
            sqlx::query("pragma busy_timeout=5000")
                .execute(&mut *connection)
                .await
                .unwrap();
        }
    }
}

// A rollback-journal reader delays SQLite's COMMIT, not BEGIN IMMEDIATE.
// A second reader gets SQLITE_BUSY only once that writer is pending.
async fn block_sqlite_commit(core: &mut Core) -> sqlx::SqliteTransaction<'static> {
    let inventory = &mut core.workshop.inventory;
    inventory.close().await;
    let file = inventory.setting("PRISM3D_FILAMENT_SQLITE_PATH").unwrap();
    let pool = SqlitePoolOptions::new()
        .connect_with(
            SqliteConnectOptions::new()
                .filename(file)
                .journal_mode(SqliteJournalMode::Delete),
        )
        .await
        .unwrap();
    let mut reader = pool.begin().await.unwrap();
    sqlx::query("select id from places")
        .fetch_all(&mut *reader)
        .await
        .unwrap();
    inventory.pool = Database::Sqlite(pool);
    core.devices = Core::register(&inventory.pool, core.adapter.clone());
    reader
}

async fn pending_commit(reader: &mut sqlx::SqliteConnection) {
    sqlx::query("pragma busy_timeout=0")
        .execute(&mut *reader)
        .await
        .unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            if let Err(error) = sqlx::query("select id from places")
                .fetch_all(&mut *reader)
                .await
            {
                assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("writer did not reach COMMIT");
}

#[tokio::test]
async fn cancelling_a_dispatched_save_keeps_the_credential_and_source_fenced_until_commit() {
    let role = Capability::Power;
    let mut core = Core::start(role).await;
    let row = bind(&core.workshop, &core.devices, role).await;
    let relink = BindingEdit {
        expected: Some(row.revision),
        ..create(role)
    };
    match &core.workshop.inventory.pool {
        Database::Postgres(pg) => {
            // A deferred FK checks the new notice only at COMMIT. Hold its
            // referenced row, not the notice INSERT or the place lock.
            sqlx::query("create table commit_gate (notice text primary key)")
                .execute(pg)
                .await
                .unwrap();
            sqlx::query("insert into commit_gate values ('places:')")
                .execute(pg)
                .await
                .unwrap();
            sqlx::query(
                "alter table filament_notices add foreign key (notice)
                 references commit_gate(notice) deferrable initially deferred not valid",
            )
            .execute(pg)
            .await
            .unwrap();
            let mut blocker = pg.begin().await.unwrap();
            let pid = sqlx::query_scalar("select pg_backend_pid() from commit_gate for update")
                .fetch_one(&mut *blocker)
                .await
                .unwrap();
            tokio::select! {
                _ = crate::place_climate::wait_until_blocked_by(pg, pid) => (),
                done = core.devices.edit(&core.workshop.admin, relink) => panic!("early reply: {done:?}"),
            }
            assert_host_locked(&core.workshop.host.pool).await;
            blocker.rollback().await.unwrap();
        }
        Database::Sqlite(_) => {
            let blocker = block_sqlite_commit(&mut core).await;
            let Database::Sqlite(pool) = &core.workshop.inventory.pool else {
                unreachable!()
            };
            let mut probe = pool.acquire().await.unwrap();
            tokio::select! {
                () = pending_commit(&mut probe) => (),
                done = core.devices.edit(&core.workshop.admin, relink) => panic!("early reply: {done:?}"),
            }
            assert_host_locked(&core.workshop.host.pool).await;
            blocker.rollback().await.unwrap();
        }
    }
    let w = &core.workshop;
    w.revoke().await;
    assert_eq!(
        core.devices.edit(&w.admin, relink).await,
        Err(DeviceError::Forbidden)
    );
    let intervals: Vec<(Uuid, bool)> = owner_sql!(
        &w.inventory.pool,
        sqlx::query_as(
            "select revision,retired_at is null from place_channels order by assigned_at"
        ),
        fetch_all
    )
    .unwrap();
    assert_eq!(intervals.len(), 2);
    assert_eq!(intervals[0], (row.revision.into(), false));
    assert_ne!(intervals[1].0, intervals[0].0);
    assert!(intervals[1].1);
    assert!(core.peer.core.lock().unwrap().handoffs().is_empty());
}
