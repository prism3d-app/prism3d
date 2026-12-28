use super::*;
use prism3d_host::HostPool;
use sqlx::Connection as _;

async fn entered(barrier: &races::Barrier) {
    timeout(Duration::from_secs(10), barrier.ready.notified())
        .await
        .expect("peer reached the requested barrier");
}

#[tokio::test]
async fn a_new_poll_can_update_live_slots_without_rewriting_an_in_flight_pair() {
    for ha in [false, true] {
        let rig = Rig::new(ha).await;
        rig.enable().await;
        let journal = Arc::new(Journal::default());
        let barrier = journal.pause.arm();
        rig.report(-50, 66., 10.);
        let monitor = rig.instrumented(journal.clone()).start();
        let mut reports = monitor.reports();
        entered(&barrier).await;
        reports.borrow_and_update();
        rig.report(-40, 55., 11.);
        monitor.changed();
        timeout(Duration::from_secs(5), reports.changed())
            .await
            .unwrap()
            .unwrap();
        let report = reports.borrow_and_update().clone().unwrap();
        assert_eq!(report.dryers, Some(DryerStatus::Pending));
        let endpoint = rig.target(Capability::Energy).endpoint;
        let live = rig
            .peer
            .provider
            .hold(endpoint)
            .await
            .unwrap()
            .latest()
            .unwrap();
        assert_eq!(measurement(live, Unit::KilowattHours), Some(11.));
        barrier.resume.notify_one();
        accepted(&mut reports).await;
        monitor.shutdown().await.unwrap();
        let attempts = journal.attempts.lock().unwrap();
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0].observed_at(), rig.at(-50));
        assert_eq!(attempts[0].energy().unwrap().get(), 10.);
        assert_eq!(attempts[1].observed_at(), rig.at(-40));
        assert_eq!(attempts[1].energy().unwrap().get(), 11.);
        rig.peer.assert_no_commands();
    }
}

#[tokio::test]
async fn disable_or_rebind_during_provider_io_cannot_adopt_the_response() {
    for rebind in [false, true] {
        let rig = Rig::new(true).await;
        rig.bind(Capability::Power).await;
        let energy = rig.bind(Capability::Energy).await;
        rig.configure().await;
        let journal = Arc::new(Journal::default());
        let barrier = rig.peer.pause().arm();
        rig.report(-50, 66., 10.);
        let monitor = rig.instrumented(journal.clone()).start();
        let mut reports = monitor.reports();
        entered(&barrier).await;
        // These writes must be possible without waiting for provider I/O.
        expect(workshop_client("admin").delete(&rig.server.url), 204).await;
        let replacement = if rebind {
            let edit = rig
                .edit(Capability::Energy, Some(energy.revision), true)
                .await
                .unwrap();
            rig.configure().await;
            edit.opened
        } else {
            None
        };
        barrier.resume.notify_one();
        accepted(&mut reports).await;
        assert!(journal.attempts.lock().unwrap().is_empty());
        if let Some(replacement) = replacement {
            rig.report(-40, 55., 11.);
            monitor.changed();
            accepted(&mut reports).await;
            let attempts = journal.attempts.lock().unwrap();
            assert_eq!(attempts.len(), 1);
            assert_eq!(attempts[0].observed_at(), rig.at(-40));
            assert_eq!(
                attempts[0].binding().energy().unwrap().revision,
                replacement.revision
            );
        }
        monitor.shutdown().await.unwrap();
        rig.peer.assert_no_commands();
    }
}

pub(super) async fn rotate(pool: &HostPool) {
    const ROTATE: &str = "update home_assistant_connection set revision=$1";
    let next = Uuid::from_u128(99);
    match pool {
        HostPool::Postgres(pg) => {
            sqlx::query(ROTATE).bind(next).execute(pg).await.unwrap();
        }
        HostPool::Sqlite(local) => {
            sqlx::query(ROTATE).bind(next).execute(local).await.unwrap();
        }
    }
}

#[tokio::test]
async fn a_refused_input_keeps_its_original_target_across_rotation_and_restart() {
    let rig = Rig::new(true).await;
    rig.enable().await;
    rig.report(-50, 66., 10.);
    let journal = Arc::new(Journal::default());
    *journal.refuse.lock().unwrap() = true;
    let monitor = rig.instrumented(journal.clone()).start();
    assert_eq!(next(&mut monitor.reports()).await.dryers, REFUSED);
    let owner = monitor.shutdown().await.unwrap();
    let original = journal.attempts.lock().unwrap()[0];
    assert_eq!(owner.unresolved_dryers().collect::<Vec<_>>(), [original]);
    rotate(rig.peer.host()).await;
    *journal.refuse.lock().unwrap() = false;
    rig.report(-40, 0., 11.);
    let monitor = owner.start();
    let report = next(&mut monitor.reports()).await;
    assert_eq!(report.status, Ok(Connection::Connected));
    assert_eq!(
        report.dryers,
        Some(DryerStatus::Gap(DryerError::Source(
            DeviceError::SourceChanged
        )))
    );
    let owner = monitor.shutdown().await.unwrap();
    let pending = owner.unresolved_dryers().collect::<Vec<_>>();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0], original);
    assert_eq!(pending[1].observed_at(), rig.at(-40));
    assert_eq!(*journal.attempts.lock().unwrap(), [original]);
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn a_replaced_source_cannot_publish_the_delayed_core_response() {
    let rig = Rig::new(true).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    let barrier = rig.peer.pause().arm();
    rig.report(-50, 66., 10.);
    let monitor = rig.instrumented(journal.clone()).start();
    entered(&barrier).await;
    const REPLACE: &str = "update home_assistant_connection set source_id=$1,revision=$2";
    let source = Uuid::from_u128(96);
    let revision = Uuid::from_u128(97);
    match rig.peer.host() {
        HostPool::Postgres(pg) => {
            sqlx::query(REPLACE)
                .bind(source)
                .bind(revision)
                .execute(pg)
                .await
                .unwrap();
        }
        HostPool::Sqlite(local) => {
            sqlx::query(REPLACE)
                .bind(source)
                .bind(revision)
                .execute(local)
                .await
                .unwrap();
        }
    }
    barrier.resume.notify_one();
    let report = next(&mut monitor.reports()).await;
    assert_eq!(report.status, Err(DeviceError::SourceChanged));
    assert_eq!(
        report.dryers,
        Some(DryerStatus::Gap(DryerError::Source(
            DeviceError::SourceChanged
        )))
    );
    monitor.shutdown().await.unwrap();
    assert!(journal.attempts.lock().unwrap().is_empty());
    rig.peer.assert_no_commands();
}

// Check actual lock conflicts, not whether a task happened to run yet.
async fn sqlite_busy(pool: &sqlx::SqlitePool) {
    let options = pool
        .connect_options()
        .as_ref()
        .clone()
        .busy_timeout(Duration::ZERO);
    let mut connection = sqlx::SqliteConnection::connect_with(&options)
        .await
        .unwrap();
    let error = sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut connection)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("5")
    );
}

async fn locked(pg: &sqlx::PgPool, statement: &'static str) {
    let error = sqlx::query(statement).execute(pg).await.unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("55P03")
    );
}

#[tokio::test]
async fn cancelling_shutdown_keeps_both_owner_fences_until_delayed_acceptance() {
    let rig = Rig::new(true).await;
    let meter = rig.enable().await;
    let journal = Arc::new(Journal::default());
    let barrier = journal.pause.arm();
    rig.report(-50, 66., 10.);
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    entered(&barrier).await;
    {
        let shutdown = monitor.shutdown();
        tokio::pin!(shutdown);
        assert!(futures_util::poll!(&mut shutdown).is_pending());
    }
    match rig.peer.host() {
        HostPool::Postgres(pg) => {
            locked(
                pg,
                "select 1 from home_assistant_connection for update nowait",
            )
            .await
        }
        HostPool::Sqlite(local) => sqlite_busy(local).await,
    }
    match &rig.db.pool {
        filament_service::Database::Postgres(pg) => {
            locked(
                pg,
                "select 1 from places where code='DRY' for no key update nowait",
            )
            .await
        }
        filament_service::Database::Sqlite(local) => sqlite_busy(local).await,
    }
    barrier.resume.notify_one();
    accepted(&mut reports).await;
    assert_eq!(
        *journal.receipts.lock().unwrap(),
        [Ok(DryerWriteOutcome::Committed)]
    );
    rotate(rig.peer.host()).await;
    expect(workshop_client("admin").delete(&rig.server.url), 204).await;
    let edit = rig
        .edit(Capability::Power, Some(meter.revision), false)
        .await
        .unwrap();
    assert_eq!(edit.closed.unwrap().revision, meter.revision);
    rig.peer.assert_no_commands();
}
