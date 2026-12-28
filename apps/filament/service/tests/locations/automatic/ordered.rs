mod provider;
mod publication;
mod races;
mod recovery;
mod release;
mod temperature;

use std::{
    future::Future,
    num::NonZeroU32,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};

use chrono::{DateTime, TimeDelta, Utc};
use filament_service::{
    Mode, Sources,
    place_climate::{MonitorAdmission, PlaceChannels, PublisherBindings},
};
use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingGrant, SensorBindings, SensorSource, bind_sensor_source,
    },
    host::{
        devices_v1::{
            Assignment, Authority, BindingEdit, Capability, DeviceError, DeviceGrant, Devices,
            Evidence, Operation, PermissionHold, Sample, Target, Transition, bind_devices,
        },
        identity_v1::{
            Action, Admission, Caller, CallerAudience, CallerIssuer, IdentityError,
            bind_caller_audience,
        },
    },
    observations::{
        dryer_inputs_v1::{
            DryerInputCursor, DryerInputGrant, DryerInputPage, DryerInputReplay, DryerReplayError,
            bind_dryer_reader,
        },
        measurements_v1::{BindingRevision, Reading, Resource, ResourceOwner, Unit},
    },
    snapshots_v1::History,
};
use prism3d_observations::Observations;
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::{config, expect, support, workshop_client};
use crate::{owner_sql, support::OwnerDatabase};
use provider::Peer;

fn id<T: From<Uuid>>(n: u128) -> T {
    Uuid::from_u128(n).into()
}

fn now() -> DateTime<Utc> {
    DateTime::from_timestamp(1_735_689_600, 0).unwrap()
}

#[derive(Clone, Copy)]
struct Point {
    at: DateTime<Utc>,
    watts: Option<f64>,
    kwh: f64,
}

struct Access(CallerAudience);

impl Authority for Access {
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async move {
            let admin = *self.0.evidence::<bool>(caller)?;
            if !admin && action != Action::ViewWorkshop {
                return Err(IdentityError::Forbidden.into());
            }
            let admission = if admin {
                Admission::Profile(id(20))
            } else {
                Admission::Guest
            };
            Ok(PermissionHold::from_guard(admission, ()))
        })
    }
}

// The owner contract reports a policy gap or expiry, not a zero-watt input.
// With the gate open, exercise the real store and checked pages.
type Fault = Arc<Mutex<Option<DryerReplayError>>>;
tokio::task_local! {
    // The fixture can release a replay page to a request while keeping
    // the independent background worker paused at a known checkpoint.
    static REQUEST_REPLAY: ();
}

struct Reader {
    inner: Arc<dyn DryerInputReplay>,
    fault: Fault,
    pause: races::Pause,
}

impl DryerInputReplay for Reader {
    fn catch_up<'a>(
        &'a self,
        grant: &'a DryerInputGrant,
        after: Option<DryerInputCursor>,
        limit: NonZeroU32,
    ) -> Pin<Box<dyn Future<Output = Result<DryerInputPage, DryerReplayError>> + Send + 'a>> {
        Box::pin(async move {
            let fault = *self.fault.lock().unwrap();
            let result = match fault {
                Some(error) if REQUEST_REPLAY.try_with(|_| ()).is_err() => Err(error),
                _ => {
                    self.inner
                        .catch_up(grant, after, limit.min(NonZeroU32::new(6).unwrap()))
                        .await
                }
            };
            if result.is_ok() {
                self.pause.after_snapshot().await;
            }
            result
        })
    }
}

struct Server {
    task: JoinHandle<Result<(), filament_service::StartError>>,
    url: String,
    sources: Sources,
    capture: release::Policy,
    fault: Fault,
    pause: races::Pause,
    clock: Arc<Mutex<DateTime<Utc>>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start(db: &OwnerDatabase, owner: &Observations) -> Self {
        Self::mount(db, owner, None).await
    }

    async fn mount(
        db: &OwnerDatabase,
        owner: &Observations,
        admission: Option<(Mode, MonitorAdmission)>,
    ) -> Self {
        let capture = release::Policy::default();
        let (issuer, access) = bind_dryer_reader(id(12));
        let fault = Arc::new(Mutex::new(Some(DryerReplayError::Unavailable)));
        let pause = races::Pause::default();
        let reader = Reader {
            inner: Arc::new(owner.dryer_reader(access)),
            fault: fault.clone(),
            pause: pause.clone(),
        };
        let mut settings = support::settings(db, test_support::catalog().to_path_buf());
        db.pool.migrate().await.unwrap();
        let clock = Arc::new(Mutex::new(now()));
        let time = clock.clone();
        let sources = Sources::ordered(
            &db.pool,
            issuer,
            Arc::new(reader),
            capture.port(),
            move || *time.lock().unwrap(),
        )
        .await
        .unwrap();
        let (listener, router) = if let Some((mode, authority)) = admission {
            settings.mode = mode;
            let router = sources.mount_ordered(&settings, authority).await.unwrap();
            let router = if mode == Mode::HomeAssistant {
                release::from_supervisor(router)
            } else {
                router
            };
            (
                tokio::net::TcpListener::bind(settings.bind).await.unwrap(),
                router,
            )
        } else {
            filament_service::start_fixture_with_machines(
                &settings,
                None,
                sources.clone(),
                tokio::sync::watch::channel(()).1,
            )
            .await
            .unwrap()
        };
        let address = listener.local_addr().unwrap();
        let router = router.layer(axum::middleware::from_fn(
            |request: axum::extract::Request, next: axum::middleware::Next| async move {
                if request.headers().contains_key("x-fixture-replay") {
                    REQUEST_REPLAY.scope((), next.run(request)).await
                } else {
                    next.run(request).await
                }
            },
        ));
        Self {
            task: tokio::spawn(filament_service::serve(listener, router)),
            sources,
            capture,
            url: format!("http://{address}/api/filament/automatic-drying/DRY"),
            fault,
            pause,
            clock,
        }
    }
}

struct Rig {
    db: OwnerDatabase,
    peer: Peer,
    devices: Devices,
    owner: Arc<PlaceChannels>,
    grant: DeviceGrant,
    caller: CallerIssuer,
    targets: Vec<Target>,
    observations: Observations,
    bindings: Arc<PublisherBindings>,
    source: Arc<SensorBindingGrant>,
    server: Server,
    _postgres: Option<test_support::Postgres>,
    _directory: tempfile::TempDir,
}

impl Rig {
    async fn new(ha: bool) -> Self {
        Self::using(ha, None).await
    }

    async fn using(ha: bool, admission: Option<(Mode, MonitorAdmission)>) -> Self {
        let db = OwnerDatabase::fresh().await;
        let directory = tempfile::tempdir().unwrap();
        let history = History {
            installation: id(10),
            timeline: id(11),
        };
        let (observations, postgres) = match db.pool.engine() {
            filament_service::Engine::Sqlite => (
                Observations::sqlite(&directory.path().join("obs"), history)
                    .await
                    .unwrap(),
                None,
            ),
            filament_service::Engine::Postgres => {
                let pg = test_support::postgres().await;
                (
                    Observations::postgres(&pg.url, history).await.unwrap(),
                    Some(pg),
                )
            }
        };
        observations.activate(id(1), None, id(3)).await.unwrap();
        let mode = admission.as_ref().map_or(Mode::Bundled, |(mode, _)| *mode);
        let server = Server::mount(&db, &observations, admission).await;
        owner_sql!(
            &db.pool,
            sqlx::query(
                "insert into places(id,code,kind,name,column_count,row_count)
             values ($1,'DRY','dryer','Box',null,null), ($2,'SHF','shelf','Shelf',1,1)"
            )
            .bind(id::<Uuid>(4))
            .bind(id::<Uuid>(5)),
            execute
        )
        .unwrap();
        let initial = Point {
            at: now() - TimeDelta::seconds(600),
            watts: Some(0.),
            kwh: 100.,
        };
        let peer = if ha {
            Peer::home_assistant(initial).await
        } else {
            Peer::direct(initial)
        };
        let owner = Arc::new(PlaceChannels::new(db.pool.clone(), mode));
        let (caller, audience) = bind_caller_audience();
        let (grant, devices) = bind_devices(
            ResourceOwner::Filament,
            Arc::new(Access(audience)),
            peer.provider.clone(),
            owner.clone(),
        );
        let catalog = devices
            .discover(&grant, &caller.issue(true))
            .await
            .unwrap()
            .unwrap();
        let targets = catalog.targets().collect();
        let (source, access) = bind_sensor_source(release::registration());
        let bindings = PublisherBindings::new(db.pool.clone(), access, server.capture.port());
        Self {
            db,
            peer,
            devices,
            owner,
            grant,
            caller,
            targets,
            observations,
            bindings: Arc::new(bindings),
            source: Arc::new(source),
            server,
            _postgres: postgres,
            _directory: directory,
        }
    }

    fn target(&self, role: Capability) -> Target {
        *self
            .targets
            .iter()
            .find(|t| t.endpoint.channel.capability == role)
            .unwrap()
    }

    fn at(&self, second: i64) -> DateTime<Utc> {
        now() + TimeDelta::seconds(second)
    }

    async fn edit(
        &self,
        role: Capability,
        expected: Option<BindingRevision>,
        select: bool,
    ) -> Result<Transition, DeviceError> {
        let edit = BindingEdit {
            resource: Resource::Place(id(4)),
            capability: role,
            expected,
            selection: select.then(|| self.target(role)),
        };
        self.owner
            .edit(&self.devices, &self.grant, &self.caller.issue(true), edit)
            .await
    }

    async fn bind(&self, role: Capability) -> Assignment {
        self.edit(role, None, true).await.unwrap().opened.unwrap()
    }

    async fn enable(&self) -> Assignment {
        let power = self.bind(Capability::Power).await;
        self.bind(Capability::Energy).await;
        self.configure().await;
        power
    }

    async fn configure(&self) {
        self.configure_as(&workshop_client("admin")).await;
    }

    async fn configure_as(&self, admin: &reqwest::Client) {
        expect(admin.put(&self.server.url).json(&config()), 204).await;
        self.backdate_setup().await;
    }

    async fn backdate_setup(&self) {
        // Move the setup, not the readings, before the deterministic trace.
        owner_sql!(
            &self.db.pool,
            |time| sqlx::query("update place_channels set assigned_at=$1 where retired_at is null")
                .bind(time(self.at(-500))),
            execute
        )
        .unwrap();
        owner_sql!(
            &self.db.pool,
            |time| sqlx::query("update dryer_settings set enabled_at=$1").bind(time(self.at(-450))),
            execute
        )
        .unwrap();
    }

    async fn submit(&self, samples: &[(i64, Option<f64>, f64)]) {
        self.submit_points(samples.iter().map(|&(second, watts, kwh)| Point {
            at: self.at(second),
            watts,
            kwh,
        }))
        .await;
    }

    async fn submit_points(&self, mut points: impl Iterator<Item = Point>) {
        self.peer.report(points.next().unwrap());
        let mut monitor = self.monitor();
        let mut reports = monitor.running().unwrap().reports();
        publication::accepted(&mut reports).await;
        for point in points {
            self.peer.report(point);
            monitor.running().unwrap().changed();
            publication::accepted(&mut reports).await;
        }
        monitor.retire().await.unwrap();
        self.peer.assert_no_commands();
    }

    async fn checkpoint(&self) -> (u64, bool) {
        let (cursor, review): (Option<sqlx::types::Json<Value>>, bool) = owner_sql!(
            &self.db.pool,
            sqlx::query_as("select input_cursor,input_review from dryer_settings"),
            fetch_one
        )
        .unwrap();
        (
            cursor.map_or(0, |row| row["position"].as_u64().unwrap()),
            review,
        )
    }

    async fn wait(&self, position: u64, review: bool) {
        tokio::time::timeout(Duration::from_secs(30), self.drive_to((position, review)))
            .await
            .expect("replay stalled");
    }

    async fn drive_to(&self, expected: (u64, bool)) {
        // Advance on each new checkpoint, not while its page is in flight.
        let mut last = None;
        let mut poll = tokio::time::interval(Duration::from_millis(25));
        loop {
            let current = self.checkpoint().await;
            if current == expected {
                return;
            }
            if last != Some(current) {
                last = Some(current);
                support::advance(Duration::from_secs(1)).await;
            }
            poll.tick().await;
        }
    }

    async fn sessions(&self) -> Value {
        expect(workshop_client("guest").get(&self.server.url), 200).await["sessions"].clone()
    }
}

fn measurement(sample: Sample, unit: Unit) -> Option<f64> {
    let Evidence::Measurement {
        unit: found,
        reading,
    } = sample.evidence()
    else {
        panic!("not a measurement")
    };
    assert_eq!(found, unit);
    match reading {
        Reading::Available { value, .. } => Some(value.get()),
        Reading::Unavailable => None,
    }
}

#[tokio::test]
async fn both_providers_record_the_same_cycle_visits_outage_and_unassigned_run() {
    for ha in [false, true] {
        let rig = Rig::new(ha).await;
        let temperature = rig.bind(Capability::Temperature).await;
        let humidity = rig.bind(Capability::RelativeHumidity).await;
        let meter = rig.enable().await;
        visits(&rig).await;
        rig.submit(&[
            (-400, Some(300.), 100.),
            (-396, Some(0.), 100.), // spike
            (-380, Some(50.), 100.),
            (-370, Some(45.), 100.),
            (-365, Some(0.), 100.),
            (-350, Some(60.), 100.), // cycle across pages
            (-320, Some(0.), 100.125),
            (-300, Some(0.), 100.25),
            (-250, Some(50.), 101.),
            (-240, Some(55.), 101.),
        ])
        .await;
        publication::interrupted(&rig).await;
        rig.submit(&[
            (-200, Some(0.), 101.),
            (-180, Some(0.), 101.),
            (-60, Some(42.), 102.),
            (-50, Some(40.), 102.),
            (-30, Some(1.), 102.5),
            (-10, Some(0.), 103.),
        ])
        .await;
        *rig.server.fault.lock().unwrap() = None;
        rig.wait(19, false).await;
        assert_history(&rig, meter).await;
        for (role, unit, expected) in [
            (temperature, Unit::Celsius, 20.),
            (humidity, Unit::Percent, 33.),
        ] {
            let reading = rig
                .devices
                .current(&rig.grant, &rig.caller.issue(false), role.key())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(measurement(reading.sample, unit), Some(expected));
        }
    }
}

async fn visits(rig: &Rig) {
    owner_sql!(&rig.db.pool, sqlx::query(
        "insert into spools (id,place_id,code,starting_weight_grams,remaining_weight_grams,bought_as)
         values ($1,$2,'A2222',1000,750,'spool')"
    ).bind(id::<Uuid>(6)).bind(id::<Uuid>(4)),execute).unwrap();
    owner_sql!(
        &rig.db.pool,
        sqlx::query("update spools set place_id=null"),
        execute
    )
    .unwrap();
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query("update dryer_visits set arrived_at=$1,left_at=$2")
            .bind(time(rig.at(-390)))
            .bind(time(rig.at(-360))),
        execute
    )
    .unwrap();
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query(
            "insert into dryer_visits (place_id,spool_id,arrived_at,left_at) values ($1,$2,$3,$4)"
        )
        .bind(id::<Uuid>(4))
        .bind(id::<Uuid>(6))
        .bind(time(rig.at(-345)))
        .bind(time(rig.at(-310))),
        execute
    )
    .unwrap();
}

async fn assert_history(rig: &Rig, meter: Assignment) {
    let sessions = rig.sessions().await;
    assert_eq!(sessions.as_array().unwrap().len(), 3);
    assert_eq!(sessions[0]["reason"], "unassigned");
    assert_eq!(sessions[0]["energy_kwh"], 0.5);
    assert_eq!(sessions[1]["reason"], "interrupted");
    assert_eq!(sessions[1]["last_reading"], json!(rig.at(-240)));
    assert_eq!(sessions[1]["ended_at"], Value::Null);
    let recorded = &sessions[2];
    assert_eq!(recorded["status"], "recorded");
    assert_eq!(recorded["started_at"], json!(rig.at(-380)));
    assert_eq!(recorded["ended_at"], json!(rig.at(-320)));
    assert_eq!(recorded["peak_watts"], 60.);
    assert_eq!(recorded["energy_kwh"], 0.125);
    let entries: Vec<(Uuid, i64)> = owner_sql!(
        &rig.db.pool,
        sqlx::query_as(
            "select s.meter_revision,e.duration_seconds from drying_entries e
         join dryer_sessions s on s.id=e.automatic_session_id order by e.started_at"
        ),
        fetch_all
    )
    .unwrap();
    assert_eq!(
        entries,
        [(meter.revision.into(), 20), (meter.revision.into(), 25)]
    );
    correct_visits(rig, recorded).await;
}

async fn correct_visits(rig: &Rig, recorded: &Value) {
    let edit = json!({"revision":recorded["revision"],"started_at":rig.at(-380),"ended_at":rig.at(-325),
        "spools":[{"code":"A2222","started_at":rig.at(-370),"ended_at":rig.at(-330)}]});
    let url = format!("{}/{}", rig.server.url, recorded["id"].as_str().unwrap());
    expect(workshop_client("guest").put(&url).json(&edit), 403).await;
    expect(workshop_client("member").put(&url).json(&edit), 204).await;
    let updated = rig.sessions().await;
    assert_eq!(updated[2]["ended_at"], json!(rig.at(-325)));
    assert_eq!(updated[2]["detected_end"], json!(rig.at(-320)));
    let durations: Vec<i64> = owner_sql!(
        &rig.db.pool,
        sqlx::query_scalar("select duration_seconds from drying_entries"),
        fetch_all
    )
    .unwrap();
    assert_eq!(durations, [40]);
}
