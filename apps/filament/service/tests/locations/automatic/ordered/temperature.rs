//! A temperature projection never has to manufacture a pair or wait for
//! detection. Exercise the same assisted routes, worker and inventory.

mod authority;
mod history;

use super::*;
use prism3d_contracts::{
    filament::sensor_bindings_v1::{SensorBindingError, SensorBindingSnapshot},
    host::devices_v1::SourceHold,
    observations::measurements_v1::{Finite, Quality},
};

fn reading(value: f64) -> Reading {
    Reading::Available {
        value: Finite::new(value).unwrap(),
        quality: Quality::Measured,
        target: Finite::new(105.),
    }
}

fn sample(target: Target, input: u128, at: DateTime<Utc>, reading: Reading) -> Sample {
    Sample::new(
        target,
        id(input),
        at,
        at + TimeDelta::seconds(90),
        Evidence::Measurement {
            unit: Unit::Celsius,
            reading,
        },
    )
    .unwrap()
}

impl Rig {
    fn path(&self, path: &str) -> String {
        self.server.url.replace("automatic-drying/DRY", path)
    }

    async fn source_hold(&self) -> Box<dyn SourceHold> {
        self.peer
            .provider
            .hold(self.target(Capability::Temperature).endpoint)
            .await
            .unwrap()
    }

    async fn record(
        &self,
        before: &SensorBindingSnapshot,
        sample: Sample,
    ) -> Result<(), SensorBindingError> {
        self.bindings
            .record_assisted_temperature(&self.source, before, sample, self.source_hold().await)
            .await
    }

    async fn measure(&self, input: u128, at: DateTime<Utc>, reading: Reading) {
        let before = self.bindings.current(&self.source).await.unwrap();
        let observation = sample(self.target(Capability::Temperature), input, at, reading);
        self.record(&before, observation).await.unwrap();
    }

    async fn start_plan(&self, detected: Option<Uuid>) -> Uuid {
        owner_sql!(
            &self.db.pool,
            sqlx::query(
                "insert into spools(id,code,starting_weight_grams,remaining_weight_grams,bought_as)
             values ($1,'A2222',1000,750,'spool')"
            )
            .bind(id::<Uuid>(6)),
            execute
        )
        .unwrap();
        let form = json!({
            "spools":["A2222"],"target_temperature_celsius":55,"target_hours":1,
            "detected_id":detected
        });
        let answer = expect(
            workshop_client("member")
                .post(self.path("assisted-drying/DRY"))
                .header("x-fixture-replay", "yes")
                .json(&form),
            201,
        )
        .await;
        serde_json::from_value(answer["id"].clone()).unwrap()
    }

    pub(super) async fn manual_plan(&self, second: i64) -> Uuid {
        let session = self.start_plan(None).await;
        // Shift the database-created timer and participant into the trace.
        owner_sql!(
            &self.db.pool,
            |time| sqlx::query("update dryer_sessions set started_at=$1")
                .bind(time(self.at(second))),
            execute
        )
        .unwrap();
        owner_sql!(
            &self.db.pool,
            |time| sqlx::query("update assisted_visits set arrived_at=$1")
                .bind(time(self.at(second))),
            execute
        )
        .unwrap();
        session
    }

    pub(super) async fn only_plan(&self, session: Uuid, status: &str, peak: Option<f64>) -> Value {
        let sessions = self.sessions().await;
        assert_eq!(sessions.as_array().unwrap().len(), 1);
        let plan = &sessions[0];
        assert_eq!(plan["id"], json!(session));
        assert_eq!(plan["status"], status);
        assert_eq!(plan["target_temperature_celsius"], 55);
        assert_eq!(plan["target_seconds"], 3600);
        assert_eq!(plan.get("peak_temperature_celsius"), Some(&json!(peak)));
        plan.clone()
    }

    pub(super) async fn finish_plan(&self, active: &Value, end: DateTime<Utc>) {
        let url = self.path(&format!(
            "assisted-drying/DRY/{}/finish",
            active["id"].as_str().unwrap()
        ));
        let form = json!({"revision":active["revision"],"finished_at":end});
        let member = workshop_client("member");
        expect(member.post(&url).json(&form), 204).await;
        let stale = expect(member.post(url).json(&form), 409).await;
        assert_eq!(stale["code"], "dryer_session_changed");
    }

    pub(super) async fn witnesses(&self) -> Vec<(Uuid, Uuid, i64, i32, f64)> {
        owner_sql!(
            &self.db.pool,
            sqlx::query_as(
                "select revision,observation_id,observed_seconds,observed_nanos,celsius
             from assisted_channel_temperatures order by observation_id"
            ),
            fetch_all
        )
        .unwrap()
    }

    async fn sensor(&self, from: i64) -> BindingRevision {
        let bound = self.bind(Capability::Temperature).await;
        self.assigned_from(from).await;
        bound.revision
    }

    async fn assigned_from(&self, from: i64) {
        owner_sql!(&self.db.pool, |time| sqlx::query(
            "update place_channels set assigned_at=$1 where role='temperature' and retired_at is null"
        ).bind(time(self.at(from))), execute).unwrap();
    }
}

#[tokio::test]
async fn a_late_in_window_reading_beats_a_hotter_one_after_the_manual_finish() {
    let mut rig = Rig::new(false).await;
    let revision = rig.sensor(-9000).await;
    let session = rig.manual_plan(-7200).await;
    rig.measure(1, rig.at(-7200) - TimeDelta::nanoseconds(1), reading(111.))
        .await;
    rig.only_plan(session, "active", None).await;
    rig.measure(2, rig.at(-7200), reading(0.)).await;
    rig.only_plan(session, "active", Some(0.)).await;
    let end = rig.at(-20) + TimeDelta::nanoseconds(451);
    rig.measure(3, end, reading(80.)).await;
    rig.measure(4, end + TimeDelta::nanoseconds(1), reading(85.))
        .await;
    let earlier = end - TimeDelta::nanoseconds(1);
    rig.measure(5, earlier, reading(48.)).await;
    rig.measure(6, earlier, reading(51.25)).await;
    rig.measure(6, earlier, reading(51.25)).await;
    rig.measure(8, end, reading(47.)).await;
    assert_eq!(rig.witnesses().await.len(), 5);
    rig.bindings.retire_assisted_temperature().await.unwrap();
    rig.db.reopen().await;
    rig.server = Server::start(&rig.db, &rig.observations).await;
    let (grant, access) = bind_sensor_source(SensorSource {
        id: id(1),
        generation: id(3),
    });
    rig.bindings = Arc::new(PublisherBindings::new(
        rig.db.pool.clone(),
        access,
        rig.server.capture.port(),
    ));
    rig.source = Arc::new(grant);
    let active = rig.only_plan(session, "active", Some(85.)).await;
    assert_eq!(active["ended_at"], Value::Null);
    assert_eq!(active["peak_watts"], Value::Null);
    rig.finish_plan(&active, end).await;
    rig.measure(7, rig.at(-40), reading(99.)).await;
    let saved = rig.only_plan(session, "recorded", Some(51.25)).await;
    assert_eq!(saved["started_at"], json!(rig.at(-7200)));
    assert_eq!(saved["ended_at"], json!(rig.at(-20)));
    assert_eq!(saved["detected_end"], Value::Null);
    assert_eq!(
        rig.witnesses().await,
        [(revision.into(), id(6), end.timestamp(), 450, 51.25)]
    );
}

#[tokio::test]
async fn sustained_standby_and_correction_keep_the_same_plan_and_measured_witness() {
    let rig = Rig::new(false).await;
    let temperature = rig.sensor(-500).await;
    let power = rig.enable().await;
    let session = rig.manual_plan(-100).await;
    rig.measure(1, rig.at(-98), reading(40.)).await;
    rig.submit(&[(-65, Some(55.), 10.), (-55, Some(63.), 10.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let active = rig.only_plan(session, "active", Some(40.)).await;
    assert_eq!(active["detected_start"], json!(rig.at(-65)));
    rig.measure(2, rig.at(-31), reading(84.)).await;
    rig.measure(3, rig.at(-40), reading(52.75)).await;
    rig.submit(&[(-35, Some(0.), 10.125), (-15, Some(0.), 10.25)])
        .await;
    rig.wait(4, false).await;
    let saved = rig.only_plan(session, "recorded", Some(52.75)).await;
    assert_eq!(saved["started_at"], json!(rig.at(-100)));
    assert_eq!(saved["ended_at"], json!(rig.at(-35)));
    assert_eq!(saved["detected_end"], saved["ended_at"]);
    assert_eq!(saved["peak_watts"], 63.);
    assert_eq!(saved["energy_kwh"], 0.125);
    let edit = json!({
        "revision":saved["revision"], "started_at":rig.at(-95),"ended_at":rig.at(-45),
        "spools":[{"code":"A2222","started_at":rig.at(-90),"ended_at":rig.at(-50)}]
    });
    let review = format!("{}/{session}", rig.server.url);
    let member = workshop_client("member");
    expect(member.put(&review).json(&edit), 204).await;
    expect(member.put(&review).json(&edit), 409).await;
    let corrected = rig.only_plan(session, "recorded", Some(52.75)).await;
    assert_eq!(corrected["corrected"], true);
    assert_eq!(corrected["spools"], edit["spools"]);
    assert_eq!(corrected["detected_end"], saved["detected_end"]);
    assert_eq!(
        rig.witnesses().await,
        [(temperature.into(), id(3), rig.at(-40).timestamp(), 0, 52.75)]
    );
    let entry: (Uuid, Uuid, i64, i64) = owner_sql!(
        &rig.db.pool,
        sqlx::query_as(
            "select d.id,d.meter_revision,e.duration_seconds,s.tail
         from dryer_sessions d join drying_entries e on e.automatic_session_id=d.id
         join dryer_completion_streams s on d.place_id=s.place_id"
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(entry, (session, power.revision.into(), 40, 2));
}

#[tokio::test]
async fn attaching_to_a_detected_run_uses_its_exact_opening_not_the_truncated_inventory_time() {
    let rig = Rig::new(false).await;
    rig.sensor(-500).await;
    rig.enable().await;
    let start = rig.at(-65) + TimeDelta::nanoseconds(501);
    rig.submit_points([start, rig.at(-54)].into_iter().map(|at| Point {
        at,
        watts: Some(50.),
        kwh: 1.,
    }))
    .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let active = rig.sessions().await;
    let detected = serde_json::from_value(active[0]["id"].clone()).unwrap();
    let session = rig.start_plan(Some(detected)).await;
    assert_eq!(session, detected);
    rig.measure(1, start - TimeDelta::nanoseconds(1), reading(90.))
        .await;
    rig.measure(2, start, reading(49.)).await;
    rig.submit(&[(-35, Some(0.), 1.), (-15, Some(0.), 1.)])
        .await;
    rig.wait(4, false).await;
    rig.only_plan(session, "recorded", Some(49.)).await;
}

// This plug also reports its own enclosure temperature. It must not
// supply the reading for the separately assigned dryer thermometer.
async fn separate_meter(rig: &Rig) -> Uuid {
    let point = |second, watts| Point {
        at: rig.at(second),
        watts,
        kwh: 10.,
    };
    let meter = Peer::direct_source(point(-65, Some(53.)), 8);
    let (caller, audience) = bind_caller_audience();
    let refresh = prism3d_host::power::PowerRefresh::independent(
        meter.provider.clone(),
        Arc::new(Access(audience)),
    );
    let devices = filament_service::place_climate::PlaceDevices::local(
        rig.db.pool.clone(),
        Mode::Standalone,
        |owner| refresh.filament(owner),
    )
    .unwrap();
    let admin = caller.issue(true);
    let power = devices
        .discover(&admin)
        .await
        .unwrap()
        .unwrap()
        .into_iter()
        .find(|t| t.endpoint.channel.capability == Capability::Power)
        .unwrap();
    devices
        .edit(
            &admin,
            BindingEdit {
                resource: Resource::Place(id(4)),
                capability: Capability::Power,
                expected: None,
                selection: Some(power),
            },
        )
        .await
        .unwrap();
    rig.configure().await;
    let session = rig.manual_plan(-4000).await;
    let source = SensorSource {
        id: id(8),
        generation: id(3),
    };
    rig.observations
        .activate(source.id, None, source.generation)
        .await
        .unwrap();
    let mut monitor = rig
        .server
        .sources
        .monitor(refresh, source, |access| {
            rig.observations.dryer_writer(access)
        })
        .unwrap();
    let running = monitor.running().unwrap();
    let mut reports = running.reports();
    publication::accepted(&mut reports).await;
    for next in [point(-55, Some(49.)), point(-45, None)] {
        meter.report(next);
        running.changed();
        publication::accepted(&mut reports).await;
    }
    monitor.retire().await.unwrap();
    meter.assert_no_commands();
    session
}

#[tokio::test]
async fn an_outage_or_estimate_does_not_supply_temperature_or_stop_an_overdue_plan() {
    let rig = Rig::new(false).await;
    rig.sensor(-500).await;
    let session = separate_meter(&rig).await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(3, false).await;
    rig.measure(1, rig.at(-60), Reading::Unavailable).await;
    rig.measure(
        2,
        rig.at(-50),
        Reading::Available {
            value: Finite::new(47.).unwrap(),
            target: Finite::new(99.),
            quality: Quality::Estimated,
        },
    )
    .await;
    let active = rig.only_plan(session, "active", None).await;
    assert_eq!(active["ended_at"], Value::Null);
    assert_eq!(active["power_interrupted"], true);
    rig.finish_plan(&active, rig.at(-15)).await;
    let saved = rig.only_plan(session, "recorded", None).await;
    assert_eq!(saved["detected_end"], Value::Null);
    assert_eq!(saved["peak_watts"], 53.);
    assert!(rig.witnesses().await.is_empty());
}

#[tokio::test]
async fn a_thermometer_without_a_detector_records_only_its_own_plan() {
    let rig = Rig::new(true).await;
    let revision = rig.sensor(-500).await;
    let session = rig.manual_plan(-100).await;
    rig.submit(&[(-60, Some(90.), 10.)]).await;
    let active = rig.only_plan(session, "active", Some(20.)).await;
    assert_eq!(active["detected_start"], Value::Null);
    assert_eq!(rig.witnesses().await[0].0, Uuid::from(revision));
    rig.finish_plan(&active, rig.at(-20)).await;
    rig.only_plan(session, "recorded", Some(20.)).await;
}
