//! Real SQLite Host and independent Machines store, with a loopback Core.
#[path = "contention.rs"]
mod contention;

use super::*;
use prism3d_contracts::{
    host::devices_v1::Provider,
    observations::measurements_v1::{
        MeasurementWriter, Observation, ProducerAccess, ProducerGrant, WriteError, WriteOutcome,
    },
};
use prism3d_identity::{cookie::Way, cookie_headers::SESSION_COOKIE};
use std::sync::OnceLock;
use test_support::HostDatabase;
use tokio::sync::Notify;

// Freeze the device admission clock ahead of ingress, but within the personal
// lifetime so the issued session was created before ingress's real clock.
fn admission_time() -> DateTime<Utc> {
    static ADMISSION: OnceLock<DateTime<Utc>> = OnceLock::new();
    *ADMISSION.get_or_init(|| conformance::at(Utc::now().timestamp()) + TimeDelta::days(1))
}

struct Local {
    db: HostDatabase,
    _machines: common::MachinesDatabase,
    host: prism3d_identity::Host,
    identity: Arc<LocalIdentity>,
    peer: Peer,
    power: PowerDevices,
    adapter: Arc<LocalHomeAssistant>,
    refresh: PowerRefresh,
    machine: MachineId,
    second: Arc<AtomicI64>,
}

impl Local {
    async fn start(kind: Capability) -> Self {
        let db = HostDatabase::start_sqlite().await;
        let sql = db.pool.sqlite().unwrap();
        let machines = common::MachinesDatabase::new().await;
        let machine = printer(&machines.pool).await.into();
        let peer = Peer::start(kind, "/api/websocket").await;
        let host = prism3d_identity::Host {
            product: prism3d_identity::Product::Prism3D,
            pool: db.pool.clone(),
            grant_fences: Default::default(),
            session_key: Arc::new(*common::session_key()),
            public_url: "http://localhost".into(),
            providers: Arc::new(vec![]),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            web_index: None,
            login_index: None,
        };
        let identity = Arc::new(LocalIdentity::new(host.clone()).with_device_clock(admission_time));
        sqlx::query("insert into profiles (id,name,workshop_role) values ($1,'Pat','admin')")
            .bind(Uuid::from_u128(10))
            .execute(sql)
            .await
            .unwrap();
        sqlx::query("insert into passkeys (id,profile_id,credential_id,credential,label) values ($1,$2,$3,'{}','Fixture')")
            .bind(Uuid::from_u128(11)).bind(Uuid::from_u128(10)).bind(&[1_u8][..])
            .execute(sql).await.unwrap();
        sqlx::query("insert into home_assistant_connection (source_id, revision, url, access_token) values ($1, $2, $3, 'fixture')")
            .bind(Uuid::from_u128(1)).bind(Uuid::from_u128(2)).bind(&peer.address)
            .execute(sql).await.unwrap();
        let second = Arc::new(AtomicI64::new(100));
        let clock = second.clone();
        let (refresh, adapter) = PowerRefresh::home_assistant(
            identity
                .home_assistant_devices(Uuid::from_u128(3).into())
                .with_fixture_clock(Arc::new(move || {
                    conformance::at(clock.load(Ordering::SeqCst))
                })),
        );
        let power = port(&machines.pool, &refresh, second.clone());
        Self {
            db,
            _machines: machines,
            host,
            identity,
            peer,
            power,
            adapter,
            refresh,
            machine,
            second,
        }
    }

    async fn headers(&self, seconds: i64) -> HeaderMap {
        // Backdate the personal session so it expires at the exact device margin.
        let issued_at = admission_time() + TimeDelta::seconds(seconds) - TimeDelta::days(14);
        let cookie = test_support::browser_cookie_at(
            &self.host.pool,
            &self.host.session_key,
            Way::Passkey(Uuid::from_u128(11)),
            Uuid::from_u128(10),
            0,
            issued_at,
        )
        .await;
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            format!("{SESSION_COOKIE}={cookie}").parse().unwrap(),
        );
        headers
    }

    async fn caller(&self, seconds: i64) -> Caller {
        self.identity
            .verified_session(&self.headers(seconds).await)
            .await
            .unwrap()
            .unwrap()
            .0
    }

    async fn bind(&self, admin: &Caller, kind: Capability) -> Assignment {
        let selected = target(kind);
        let catalog = self.power.discover(admin).await.unwrap().unwrap();
        assert_eq!(catalog.targets().collect::<Vec<_>>(), [selected]);
        let edit = BindingEdit {
            resource: Resource::Machine(self.machine),
            capability: kind,
            expected: None,
            selection: Some(selected),
        };
        let row = self.power.edit(admin, edit).await.unwrap().opened.unwrap();
        self.second.store(110, Ordering::SeqCst);
        self.peer
            .change(|core| core.states[0]["last_reported"] = json!(row.from));
        self.adapter.provider().refresh().await.unwrap();
        row
    }
}

#[tokio::test]
async fn sqlite_poll_can_refresh_during_publication_but_rotation_stays_locked() {
    let mut local = Local::start(Capability::Power).await;
    let admin = local.caller(3600).await;
    let row = local.bind(&admin, Capability::Power).await;
    let pause = Arc::new(Pause::default());
    local
        .refresh
        .capture(row.endpoint, |access| PausedWriter {
            access,
            pause: pause.clone(),
        })
        .unwrap();
    let monitor = local.refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(5), pause.started.notified())
        .await
        .unwrap();
    let mut writer = local.db.pool.sqlite().unwrap().acquire().await.unwrap();
    sqlx::query("pragma busy_timeout=0")
        .execute(&mut *writer)
        .await
        .unwrap();
    let rotate = || {
        sqlx::query("update home_assistant_connection set revision=$1").bind(Uuid::from_u128(77))
    };
    let error = rotate().execute(&mut *writer).await.unwrap_err();
    assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");

    local.peer.change(|core| core.fault = Fault::Disconnect);
    local.second.store(125, Ordering::SeqCst);
    monitor.changed();
    let status = timeout(
        Duration::from_secs(5),
        reports.wait_for(|r| {
            r.as_ref()
                .is_some_and(|r| r.status == Err(DeviceError::Unavailable))
        }),
    )
    .await
    .unwrap()
    .unwrap()
    .clone()
    .unwrap();
    assert!(status.pending.contains(&row.endpoint));
    let slot = local
        .adapter
        .provider()
        .hold(row.endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(slot.observed_at(), conformance::at(125));
    assert_eq!(slot.freshness(conformance::at(125)), Freshness::Unavailable);
    assert_separate_admission_times_out(&local.power, &admin, row).await;
    pause.resume.notify_one();
    monitor.shutdown().await.unwrap();
    let live = local
        .power
        .current(&admin, row.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(live.sample, slot);
    sqlx::query("pragma busy_timeout=5000")
        .execute(&mut *writer)
        .await
        .unwrap();
    assert_eq!(
        rotate()
            .execute(&mut *writer)
            .await
            .unwrap()
            .rows_affected(),
        1
    );
}

async fn assert_separate_admission_times_out(
    power: &PowerDevices,
    admin: &Caller,
    row: Assignment,
) {
    // A human request cannot borrow the publisher's SQLite reservation.
    // Advance the admission deadline while the writer is paused.
    tokio::time::pause();
    let check = power.current(admin, row.key());
    tokio::pin!(check);
    assert!(futures::poll!(&mut check).is_pending());
    tokio::time::advance(Duration::from_secs(6)).await;
    assert_eq!(check.await, Err(DeviceError::Unavailable));
    tokio::time::resume();
}

#[derive(Default)]
struct Pause {
    started: Notify,
    resume: Notify,
}

struct PausedWriter {
    access: ProducerAccess,
    pause: Arc<Pause>,
}

impl MeasurementWriter for PausedWriter {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        input: Observation,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant, input.series)?;
            if input.reading != Reading::Unavailable {
                self.pause.started.notify_one();
                self.pause.resume.notified().await;
            }
            Ok(WriteOutcome::Committed)
        })
    }
}

#[tokio::test]
async fn an_unconfigured_source_is_distinct_from_an_outage_or_a_failed_host() {
    let local = Local::start(Capability::Power).await;
    let sql = local.db.pool.sqlite().unwrap();
    sqlx::query("delete from home_assistant_connection")
        .execute(sql)
        .await
        .unwrap();
    let monitor = local.refresh.start();
    let mut reports = monitor.reports();
    assert_eq!(
        next_report(&mut reports).await.status,
        Ok(Connection::Unconfigured)
    );
    sqlx::query("insert into home_assistant_connection (source_id, revision, url, access_token) values ($1, $2, $3, 'fixture')")
        .bind(Uuid::from_u128(1)).bind(Uuid::from_u128(2)).bind(&local.peer.address)
        .execute(sql).await.unwrap();
    monitor.changed();
    assert_eq!(
        next_report(&mut reports).await.status,
        Ok(Connection::Connected)
    );
    sql.close().await;
    monitor.changed();
    assert_eq!(
        next_report(&mut reports).await.status,
        Err(DeviceError::Unavailable)
    );
    monitor.shutdown().await.unwrap();
    assert!(local.peer.core.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn sqlite_host_binds_reads_and_dispatches_once_under_the_same_authority() {
    let local = Local::start(Capability::Switch).await;
    let admin = local.caller(3600).await;
    let row = local.bind(&admin, Capability::Switch).await;
    let current = local
        .power
        .current(&admin, row.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        current.sample.evidence(),
        Evidence::Switch(Some(SwitchState::Off))
    );
    let target = current.sample.target();
    let send = || {
        local
            .power
            .set_switch(&admin, row.key(), target, SwitchState::On)
    };
    assert_eq!(send().await, Ok(SwitchOutcome::Acknowledged));
    sqlx::query("delete from passkeys")
        .execute(local.db.pool.sqlite().unwrap())
        .await
        .unwrap();
    assert_eq!(send().await, Err(DeviceError::Forbidden));
    assert_eq!(
        local.peer.core.lock().unwrap().handoffs(),
        [(target, SwitchState::On)]
    );
}

#[tokio::test]
async fn a_user_can_only_monitor_bound_devices_and_loses_access_on_suspension() {
    let local = Local::start(Capability::Switch).await;
    let admin = local.caller(3600).await;
    let row = local.bind(&admin, Capability::Switch).await;
    let sql = local.db.pool.sqlite().unwrap();
    sqlx::query("update profiles set workshop_role='user'")
        .execute(sql)
        .await
        .unwrap();
    let user = local.caller(3600).await;
    let read = || local.power.current(&user, row.key());
    let live = read().await.unwrap().unwrap();
    assert_eq!(live.freshness, Freshness::Fresh);
    assert_eq!(
        local.power.discover(&user).await,
        Err(DeviceError::Forbidden)
    );
    let detach = BindingEdit {
        resource: row.resource,
        capability: Capability::Switch,
        expected: Some(row.revision),
        selection: None,
    };
    assert_eq!(
        local.power.edit(&user, detach).await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        local
            .power
            .set_switch(&user, row.key(), live.sample.target(), SwitchState::Off)
            .await,
        Err(DeviceError::Forbidden)
    );
    sqlx::query("update profiles set suspended=1, access_version=access_version+1")
        .execute(sql)
        .await
        .unwrap();
    assert_eq!(read().await, Err(DeviceError::Forbidden));
    assert_eq!(
        local
            .power
            .key(&user, local.machine, Capability::Switch)
            .await,
        Err(DeviceError::Forbidden)
    );
    assert!(local.peer.core.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn short_sessions_and_rotated_credentials_cannot_issue_a_command() {
    let local = Local::start(Capability::Switch).await;
    let admin = local.caller(61).await;
    let row = local.bind(&admin, Capability::Switch).await;
    let old = target(Capability::Switch);
    let short = local.caller(60).await;
    assert_eq!(
        local
            .power
            .set_switch(&short, row.key(), old, SwitchState::On)
            .await,
        Err(DeviceError::Forbidden)
    );
    let sql = local.db.pool.sqlite().unwrap();
    sqlx::query("update home_assistant_connection set revision=$1, access_token='rotated'")
        .bind(Uuid::from_u128(90))
        .execute(sql)
        .await
        .unwrap();
    let send = || {
        local
            .power
            .set_switch(&admin, row.key(), old, SwitchState::On)
    };
    assert_eq!(send().await, Err(DeviceError::SourceChanged));
    local.peer.change(|core| {
        core.token = "rotated";
        core.states[0]["last_reported"] = json!(conformance::at(115));
    });
    local.second.store(120, Ordering::SeqCst);
    local.adapter.provider().refresh().await.unwrap();
    assert_eq!(send().await, Err(DeviceError::SourceChanged));
    sqlx::query("delete from home_assistant_connection")
        .execute(sql)
        .await
        .unwrap();
    assert_eq!(send().await, Err(DeviceError::SourceChanged));
    assert!(local.peer.core.lock().unwrap().sent.is_empty());
    let detach = BindingEdit {
        resource: row.resource,
        capability: Capability::Switch,
        expected: Some(row.revision),
        selection: None,
    };
    assert_eq!(
        local
            .power
            .edit(&admin, detach)
            .await
            .unwrap()
            .closed
            .unwrap()
            .key(),
        row.key()
    );
}

#[tokio::test]
async fn discovery_releases_the_writer_during_io_and_rechecks_the_exact_session() {
    let local = Local::start(Capability::Power).await;
    let admin = local.caller(3600).await;
    let pause = local.peer.pause("get_states");
    let (result, ()) = tokio::join!(local.power.discover(&admin), async {
        timeout(Duration::from_secs(5), pause.waiting.notified())
            .await
            .unwrap();
        sqlx::query("update profiles set suspended=1")
            .execute(local.db.pool.sqlite().unwrap())
            .await
            .unwrap();
        pause.resume.notify_one();
    });
    assert_eq!(result, Err(DeviceError::Forbidden));
}

#[tokio::test]
async fn cancellation_after_dispatch_keeps_the_host_writer_until_receipt() {
    let local = Local::start(Capability::Switch).await;
    let admin = local.caller(3600).await;
    let row = local.bind(&admin, Capability::Switch).await;
    let target = target(Capability::Switch);
    let pause = local.peer.pause("call_service");
    tokio::select! {
        () = pause.waiting.notified() => (),
        done = local.power.set_switch(&admin, row.key(), target, SwitchState::On) => panic!("premature completion: {done:?}"),
    }
    let mut writer = local.db.pool.sqlite().unwrap().acquire().await.unwrap();
    sqlx::query("pragma busy_timeout=0")
        .execute(&mut *writer)
        .await
        .unwrap();
    let error = sqlx::query("delete from passkeys")
        .execute(&mut *writer)
        .await
        .unwrap_err();
    assert_eq!(error.as_database_error().unwrap().code().unwrap(), "5");
    sqlx::query("pragma busy_timeout=5000")
        .execute(&mut *writer)
        .await
        .unwrap();
    pause.resume.notify_one();
    sqlx::query("delete from passkeys")
        .execute(&mut *writer)
        .await
        .unwrap();
    assert_eq!(
        local.power.current(&admin, row.key()).await,
        Err(DeviceError::Forbidden)
    );
    assert_eq!(
        local.peer.core.lock().unwrap().handoffs(),
        [(target, SwitchState::On)]
    );
}
