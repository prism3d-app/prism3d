//! The SQLite history writer can occupy the Host writer for the full
//! admission budget. Installed capture must stay off while this is possible.

use super::*;
use prism3d_contracts::{
    observations::measurements_v1::{HistoryPoint, TimeRange, bind_reader},
    snapshots_v1::History,
};
use prism3d_host::{HostTransaction, power::PowerMonitor};
use prism3d_http::ApiError;
use prism3d_identity::sign_in::permissions::admin_write;
use prism3d_observations::Observations;
use sqlx::{Connection as _, SqliteConnection, sqlite::SqliteConnectOptions};
use tokio::time::Instant;

// A pending poll report precedes the source hold. Signal from inside that
// hold instead, without pausing the writer or changing its result.
struct Announce<W> {
    writer: W,
    started: Arc<Notify>,
}

impl<W: MeasurementWriter> MeasurementWriter for Announce<W> {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        input: Observation,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        self.started.notify_one();
        self.writer.submit(grant, input)
    }
}

async fn measured<T>(name: &str, operation: impl Future<Output = T>) -> (T, Duration) {
    let start = Instant::now();
    let result = operation.await;
    let elapsed = start.elapsed();
    eprintln!("{name}: {elapsed:?}");
    (result, elapsed)
}

// One writer alone would race the identical five-second admission and
// SQLite busy timeouts. After a shorter independent writer actually hits
// SQLITE_BUSY, let a second channel start under the same source reservation.
async fn overlap(db: &HostDatabase, peer: &Peer, monitor: &PowerMonitor, other: Endpoint) {
    // Only the probe uses a shorter wait. Leave all three owner pools on
    // their production settings and the Tokio clock running.
    let options = SqliteConnectOptions::new()
        .filename(db.sqlite_path().unwrap())
        .busy_timeout(Duration::from_secs(1));
    let mut probe = SqliteConnection::connect_with(&options).await.unwrap();
    let error = probe
        .begin_with("BEGIN IMMEDIATE")
        .await
        .expect_err("the first publisher should still exclude Host writers");
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("5")
    );
    peer.change(|core| {
        core.registry.push(json!({
            "device_id": Uuid::from(other.channel.device),
            "id": Uuid::from(other.channel.id), "entity_id": "sensor.second"
        }));
        core.states.push(json!({
            "entity_id": "sensor.second", "state": "17", "last_reported": conformance::at(105),
            "attributes": {"device_class": "power", "unit_of_measurement": "W"}
        }));
    });
    monitor.changed();
    let mut reports = monitor.reports();
    timeout(
        Duration::from_secs(5),
        reports.wait_for(|value| {
            value
                .as_ref()
                .is_some_and(|report| report.pending.len() == 2)
        }),
    )
    .await
    .unwrap()
    .unwrap();
}

async fn contend(
    host: &prism3d_identity::Host,
    power: &PowerDevices,
    machine: MachineId,
    admin: &Caller,
    edit: BindingEdit,
    headers: &axum::http::HeaderMap,
) {
    let ((view, view_wait), (change, edit_wait), (config, config_wait)) = tokio::join!(
        measured(
            "Machines view",
            power.key(admin, machine, Capability::Power)
        ),
        measured("Machines edit", power.edit(admin, edit)),
        // An unexpectedly admitted transaction must not itself block Machines.
        measured("Host configuration", async {
            admin_write(host, headers).await.map(drop)
        }),
    );
    assert_eq!(view, Err(DeviceError::Unavailable));
    assert_eq!(change, Err(DeviceError::Unavailable));
    assert!(matches!(config, Err(ApiError::Internal)));
    // Both Machines operations fail at Host admission, before the separate
    // eight-second owner wait. Settings uses SQLite's native busy timeout.
    for wait in [view_wait, edit_wait, config_wait] {
        assert!(
            (Duration::from_secs(5)..Duration::from_secs(8)).contains(&wait),
            "{wait:?}"
        );
    }
}

async fn recovered(
    local: &Local,
    admin: &Caller,
    row: Assignment,
    edit: BindingEdit,
    headers: &axum::http::HeaderMap,
) {
    let (key, view_wait) = measured(
        "Recovered view",
        local.power.key(admin, local.machine, Capability::Power),
    )
    .await;
    assert_eq!(key, Ok(Some(row.key())));
    let live = local
        .power
        .current(admin, row.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(live.sample.target(), target(Capability::Power));
    let graph = local
        .power
        .history(
            admin,
            row.key(),
            TimeRange::new(row.from, conformance::at(110)).unwrap(),
            16.try_into().unwrap(),
        )
        .await
        .unwrap();
    let [HistoryPoint::Sample(input)] = graph.points.as_slice() else {
        panic!("expected exactly the original reading")
    };
    assert_eq!(input.id, live.sample.id());
    assert_eq!(input.observed_at, row.from);
    assert_eq!(graph.summary.unwrap().mean.get(), 42.0);

    let (change, edit_wait) = measured("Recovered edit", local.power.edit(admin, edit)).await;
    assert_eq!(change.unwrap().closed.unwrap().key(), row.key());
    let (config, config_wait) =
        measured("Recovered configuration", admin_write(&local.host, headers)).await;
    let HostTransaction::Sqlite(mut tx, _) = config.unwrap() else {
        panic!("expected the SQLite Host")
    };
    let updated = sqlx::query("update home_assistant_connection set revision=$1 where revision=$2")
        .bind(Uuid::from_u128(77))
        .bind(Uuid::from_u128(2))
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(updated.rows_affected(), 1);
    tx.commit().await.unwrap();
    for wait in [view_wait, edit_wait, config_wait] {
        assert!(wait < Duration::from_secs(5), "{wait:?}");
    }
}

#[tokio::test]
async fn busy_sqlite_history_denies_admission_and_reconfiguration_until_release() {
    let mut local = Local::start(Capability::Power).await;
    let admin = local.caller(3600).await;
    let headers = local.headers(3600).await;
    let row = local.bind(&admin, Capability::Power).await;
    let edit = BindingEdit {
        resource: row.resource,
        capability: Capability::Power,
        expected: Some(row.revision),
        selection: Some(target(Capability::Power)),
    };
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("observations.sqlite3");
    let history = History {
        installation: Uuid::from_u128(71).into(),
        timeline: Uuid::from_u128(72).into(),
    };
    let store = Observations::sqlite(&path, history).await.unwrap();
    let series = row.endpoint.series().unwrap();
    store
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    local.power = local
        .power
        .with_history(issuer, Arc::new(store.reader(access)));
    let mut other = row.endpoint;
    other.channel.id = Uuid::from_u128(6).into();
    let started = Arc::new(Notify::new());
    local
        .refresh
        .capture(row.endpoint, |access| Announce {
            writer: store.writer(access),
            started: started.clone(),
        })
        .unwrap();
    local
        .refresh
        .capture(other, |access| store.writer(access))
        .unwrap();
    let options = SqliteConnectOptions::new().filename(&path);
    let mut blocker = SqliteConnection::connect_with(&options).await.unwrap();
    let lock = blocker.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let monitor = local.refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    let ((), (), (refused, publication_wait)) = tokio::join!(
        contend(
            &local.host,
            &local.power,
            local.machine,
            &admin,
            edit,
            &headers
        ),
        overlap(&local.db, &local.peer, &monitor, other),
        measured("Overlapping submissions", next_report(&mut reports)),
    );
    assert!(publication_wait >= Duration::from_secs(5));
    assert_eq!(refused.status, Ok(Connection::Connected));
    for endpoint in [row.endpoint, other] {
        assert_eq!(
            refused.writes[&endpoint],
            Err(DeviceError::Submission(WriteError::Unavailable))
        );
    }
    local.refresh = monitor.shutdown().await.unwrap();
    assert_eq!(local.refresh.unresolved().count(), 2);
    lock.rollback().await.unwrap();
    let monitor = local.refresh.start();
    let retry = next_report(&mut monitor.reports()).await;
    assert_eq!(retry.status, Ok(Connection::Connected));
    for endpoint in [row.endpoint, other] {
        assert_eq!(retry.writes[&endpoint], Ok(WriteOutcome::Committed));
    }
    local.refresh = monitor.shutdown().await.unwrap();
    assert_eq!(local.refresh.unresolved().count(), 0);
    recovered(&local, &admin, row, edit, &headers).await;
}
