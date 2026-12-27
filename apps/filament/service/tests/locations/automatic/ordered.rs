mod provider;
mod recovery;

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
    place_climate::{PlaceChannels, PublisherBindings},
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
            DryerInput, DryerInputCursor, DryerInputGrant, DryerInputPage, DryerInputReplay,
            DryerInputWriter, DryerReplayError, DryerWriteOutcome, EnergyKwh, PowerReading, Watts,
            bind_dryer_reader, bind_dryer_writer,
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
    answered: Arc<tokio::sync::Notify>,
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
            self.answered.notify_one();
            result
        })
    }
}

struct Server {
    task: JoinHandle<Result<(), filament_service::StartError>>,
    url: String,
    fault: Fault,
    answered: Arc<tokio::sync::Notify>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start(db: &OwnerDatabase, owner: &Observations) -> Self {
        let (issuer, access) = bind_dryer_reader(id(12));
        let fault = Arc::new(Mutex::new(Some(DryerReplayError::Unavailable)));
        let answered = Arc::new(tokio::sync::Notify::new());
        let reader = Reader {
            inner: Arc::new(owner.dryer_reader(access)),
            fault: fault.clone(),
            answered: answered.clone(),
        };
        let settings = support::settings(db, test_support::catalog().to_path_buf());
        db.pool.migrate().await.unwrap();
        let sources = Sources::ordered(&db.pool, issuer, Arc::new(reader), now)
            .await
            .unwrap();
        let (listener, router) = filament_service::start_fixture_with_machines(
            &settings,
            None,
            sources,
            tokio::sync::watch::channel(()).1,
        )
        .await
        .unwrap();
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
            url: format!("http://{address}/api/filament/automatic-drying/DRY"),
            fault,
            answered,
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
    bindings: PublisherBindings,
    source: SensorBindingGrant,
    server: Server,
    _directory: tempfile::TempDir,
}

impl Rig {
    async fn new(ha: bool) -> Self {
        let db = OwnerDatabase::fresh().await;
        let directory = tempfile::tempdir().unwrap();
        let history = History {
            installation: id(10),
            timeline: id(11),
        };
        let observations = Observations::sqlite(&directory.path().join("obs"), history)
            .await
            .unwrap();
        observations.activate(id(1), None, id(3)).await.unwrap();
        let server = Server::start(&db, &observations).await;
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
        let owner = Arc::new(PlaceChannels::new(db.pool.clone(), Mode::Bundled));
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
        let (source, access) = bind_sensor_source(SensorSource {
            id: id(1),
            generation: id(3),
        });
        let bindings = PublisherBindings::new(db.pool.clone(), access);
        Self {
            db,
            peer,
            devices,
            owner,
            grant,
            caller,
            targets,
            observations,
            bindings,
            source,
            server,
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
        expect(
            workshop_client("admin")
                .put(&self.server.url)
                .json(&config()),
            204,
        )
        .await;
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
        let before = self.bindings.current(&self.source).await.unwrap();
        let scope = before.dryers()[0];
        let (producer, access) = bind_dryer_writer(&self.source);
        let writer = self.observations.dryer_writer(access);
        for &(second, watts, kwh) in samples {
            let at = self.at(second);
            self.peer.report(Point { at, watts, kwh }).await;
            let power = self.read(Capability::Power).await;
            assert_eq!(power.observed_at(), at);
            let evidence = measurement(power, Unit::Watts).map_or(PowerReading::Unavailable, |n| {
                PowerReading::Available(Watts::try_new(n).unwrap())
            });
            let energy = if scope.binding().energy().is_some() {
                let counter = self.read(Capability::Energy).await;
                assert_eq!(counter.observed_at(), at);
                measurement(counter, Unit::KilowattHours).map(|n| EnergyKwh::try_new(n).unwrap())
            } else {
                None
            };
            let input = DryerInput::try_new(
                scope.binding(),
                Uuid::from(power.id()).into(),
                at,
                evidence,
                energy,
            )
            .unwrap();
            let hold = self
                .bindings
                .hold_unchanged(&self.source, &before)
                .await
                .unwrap();
            let grant = producer.issue(&hold, scope).unwrap();
            assert_eq!(
                writer.submit(&grant, &hold, input).await,
                Ok(DryerWriteOutcome::Committed)
            );
            assert_eq!(
                writer.submit(&grant, &hold, input).await,
                Ok(DryerWriteOutcome::Duplicate)
            );
        }
    }

    async fn read(&self, role: Capability) -> Sample {
        self.peer
            .provider
            .hold(self.target(role).endpoint)
            .await
            .unwrap()
            .latest()
            .unwrap()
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
        // Advance only between reads. Advancing during I/O can consume the
        // worker's timeout before the disposable database has answered.
        tokio::time::timeout(Duration::from_secs(30), async {
            while self.checkpoint().await != (position, review) {
                support::advance(Duration::from_secs(1)).await;
                self.server.answered.notified().await;
                self.wait_for_commit().await;
            }
        })
        .await
        .expect("replay stalled");
    }

    // The reader answers under the worker's settings lock. Wait for the
    // containing transaction before the next tick.
    async fn wait_for_commit(&self) {
        match &self.db.pool {
            filament_service::Database::Postgres(pg) => {
                sqlx::query("select place_id from dryer_settings for share")
                    .execute(pg)
                    .await
                    .unwrap();
            }
            filament_service::Database::Sqlite(_) => {
                self.db.pool.begin().await.unwrap().commit().await.unwrap()
            }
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
            (-235, None, 101.),
            (-234, Some(70.), 101.),
            (-220, Some(80.), 101.),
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
