//! A release change must not take ownership of the previous feed's work.

use super::*;
use filament_service::place_climate::{PlaceDevices, PlaceReading};
use filament_service::{BundlePorts, Database, StartError};
use prism3d_contracts::host::configuration_v1::bind_source_configuration;
use prism3d_host::{Host, HostSourceConfiguration, LocalIdentity, Product};
use prism3d_identity::ingress::Ingress;

async fn ordered(pool: &Database, history: &Observations) -> Result<Sources, StartError> {
    let (issuer, access) = bind_dryer_reader(id(12));
    Sources::ordered(
        pool,
        issuer,
        Arc::new(history.dryer_reader(access)),
        release::Policy::default().port(),
        now,
    )
    .await
}

pub(super) async fn review_power_selection(pool: &Database, code: &str, legacy: Uuid) {
    let place: Uuid = owner_sql!(
        pool,
        sqlx::query_scalar("select id from places where code=$1").bind(code),
        fetch_one
    )
    .unwrap();
    let peer = Peer::direct(Point {
        at: now(),
        watts: Some(55.),
        kwh: 5.,
    });
    let (issuer, audience) = bind_caller_audience();
    let admin = issuer.issue(true);
    let devices = PlaceDevices::local(pool.clone(), Mode::Bundled, |owner| {
        bind_devices(
            ResourceOwner::Filament,
            Arc::new(Access(audience)),
            peer.provider.clone(),
            owner,
        )
    })
    .unwrap();
    assert_eq!(
        devices
            .current(&admin, place.into(), Capability::Power)
            .await,
        Ok(PlaceReading::Unbound)
    );
    let target = devices
        .discover(&admin)
        .await
        .unwrap()
        .unwrap()
        .into_iter()
        .find(|target| target.endpoint.channel.capability == Capability::Power)
        .unwrap();
    let mut edit = BindingEdit {
        resource: Resource::Place(place.into()),
        capability: Capability::Power,
        expected: Some(legacy.into()),
        selection: Some(target),
    };
    assert_eq!(
        devices.edit(&admin, edit).await,
        Err(DeviceError::BindingChanged)
    );
    edit.expected = None;
    let opened = devices.edit(&admin, edit).await.unwrap().opened.unwrap();
    assert_ne!(Uuid::from(opened.revision), legacy);
    assert_eq!(
        devices
            .assignment(&admin, place.into(), Capability::Power)
            .await,
        Ok(Some(opened))
    );
}

async fn start_timer(pool: &Database, url: &str) -> Value {
    owner_sql!(
        pool,
        sqlx::query(
            "insert into spools(id,code,starting_weight_grams,remaining_weight_grams,bought_as)
             values ($1,'A2222',1000,750,'spool')"
        )
        .bind(id::<Uuid>(6)),
        execute
    )
    .unwrap();
    let user = workshop_client("user");
    let plan = json!({"spools":["A2222"],"target_temperature_celsius":55,"target_hours":1});
    let timer = expect(
        user.post(url.replace("automatic-drying", "assisted-drying"))
            .json(&plan),
        201,
    )
    .await;
    // The fixture has one timer; move it and its participant into the trace.
    for statement in [
        "update dryer_sessions set started_at=$1",
        "update assisted_visits set arrived_at=$1",
    ] {
        owner_sql!(
            pool,
            |time| sqlx::query(sqlx::AssertSqlSafe(statement))
                .bind(time(now() - TimeDelta::hours(1))),
            execute
        )
        .unwrap();
    }
    let state = expect(user.get(url), 200).await;
    let session = &state["sessions"][0];
    assert_eq!(session["id"], timer["id"]);
    assert_eq!(session["status"], "active");
    session.clone()
}

async fn finish_timer(url: &str, session: &Value) {
    let user = workshop_client("user");
    let state = expect(user.get(url), 200).await;
    assert_eq!(&state["sessions"][0], session);
    let finish = format!(
        "{}/{}/finish",
        url.replace("automatic-drying", "assisted-drying"),
        session["id"].as_str().unwrap()
    );
    expect(
        user.post(finish)
            .json(&json!({"revision":session["revision"],"finished_at":now()})),
        204,
    )
    .await;
    let saved = expect(user.get(url), 200).await;
    assert_eq!(saved["sessions"][0]["ended_at"], json!(now()));
}

#[tokio::test]
async fn an_unbound_legacy_timer_survives_restart_and_blocks_even_a_prepared_ordered_mount() {
    let db = OwnerDatabase::fresh().await;
    db.pool.migrate().await.unwrap();
    let settings = support::settings(&db, test_support::catalog().to_path_buf());
    let folder = tempfile::tempdir().unwrap();
    let history = Observations::sqlite(
        &folder.path().join("obs"),
        History {
            installation: id(10),
            timeline: id(11),
        },
    )
    .await
    .unwrap();
    let prepared = ordered(&db.pool, &history).await.unwrap();
    let dryer = super::super::super::Dryer::without_ha(support::service_on(db).await).await;
    let pool = &dryer.service.pool;
    let timer = start_timer(pool, &dryer.service.url(&dryer.path)).await;
    assert!(matches!(
        ordered(pool, &history).await,
        Err(StartError::Refused(_))
    ));
    let stale = filament_service::start_fixture_with_machines(
        &settings,
        None,
        prepared,
        tokio::sync::watch::channel(()).1,
    )
    .await;
    assert!(matches!(stale, Err(StartError::Refused(_))));
    let address = support::service_on_shared(&dryer.service).await;
    finish_timer(&format!("http://{address}{}", dryer.path), &timer).await;
    ordered(pool, &history).await.unwrap();
}

#[tokio::test]
async fn an_unbound_ordered_timer_must_finish_before_standalone_can_use_the_local_inbox() {
    let mut rig = Rig::new(false).await;
    let timer = start_timer(&rig.db.pool, &rig.server.url).await;
    let host = test_support::postgres().await;
    let mut settings = support::settings(&rig.db, test_support::catalog().to_path_buf());
    settings.mode = Mode::Standalone;
    let start = || filament_service::start_with_identity(&settings, &host.url, [7; 32], vec![]);
    assert!(matches!(start().await, Err(StartError::Refused(_))));
    rig.db.reopen().await;
    rig.server = Server::start(&rig.db, &rig.observations).await;
    finish_timer(&rig.server.url, &timer).await;
    drop(rig.server);
    let (_listener, _router) = start().await.unwrap();
}

async fn workshop(db: &OwnerDatabase, host: &Host) -> Result<axum::Router, StartError> {
    let (grant, access) = bind_source_configuration();
    let ports = BundlePorts {
        identity: Arc::new(LocalIdentity::new(host.clone())),
        host: host.clone(),
        sources: Sources::from_release(
            Arc::new(HostSourceConfiguration::new(host.pool.clone(), access)),
            grant,
        ),
        machines: None,
        material_wakes: tokio::sync::watch::channel(()).1,
        document: "index.html",
    };
    let settings = support::settings(db, test_support::catalog().to_path_buf());
    let (router, _) = filament_service::mount(&settings, db.pool.clone(), ports).await?;
    Ok(router)
}

#[tokio::test]
async fn disabling_an_ordered_detector_does_not_release_its_channels_to_the_workshop() {
    let rig = Rig::new(false).await;
    let database = test_support::HostDatabase::start_sqlite().await;
    let host = Host {
        product: Product::Prism3D,
        pool: database.pool.clone(),
        grant_fences: Default::default(),
        session_key: Arc::new([7; 32]),
        public_url: "http://localhost".into(),
        providers: Arc::default(),
        hosted_approvals: None,
        http: reqwest::Client::new(),
        web_index: None,
        login_index: None,
    };
    let power = rig.bind(Capability::Power).await;
    rig.configure().await;
    rig.submit(&[(-45, Some(55.), 3.), (-35, Some(50.), 3.), (-25, None, 3.)])
        .await;
    let mount = || workshop(&rig.db, &host);
    assert!(matches!(mount().await, Err(StartError::Refused(_))));
    assert_eq!(rig.checkpoint().await, (0, false));
    expect(
        workshop_client("admin")
            .delete(&rig.server.url)
            .header("x-fixture-replay", "yes"),
        204,
    )
    .await;
    let history = rig.sessions().await;
    assert_eq!(history[0]["reason"], "interrupted");
    assert_eq!(history[0]["ended_at"], Value::Null);
    assert!(matches!(mount().await, Err(StartError::Refused(_))));
    rig.edit(Capability::Power, Some(power.revision), false)
        .await
        .unwrap();
    assert_eq!(rig.sessions().await, history);
    drop(rig.server);
    let _router = mount().await.unwrap();
    let saved: i64 = owner_sql!(
        &rig.db.pool,
        sqlx::query_scalar("select count(*) from place_climate_bindings"),
        fetch_one
    )
    .unwrap();
    assert_eq!(saved, 0);
}

#[tokio::test]
async fn supervisor_refuses_even_a_climate_only_channel_without_a_detector() {
    let rig = Rig::new(false).await;
    let humidity = rig.bind(Capability::RelativeHumidity).await;
    let host = test_support::postgres().await;
    let mut settings = support::settings(&rig.db, test_support::catalog().to_path_buf());
    settings.mode = Mode::HomeAssistant;
    let offline = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let verifier = Ingress::fixture(offline.local_addr().unwrap().port());
    let result = filament_service::start_home_assistant(&settings, verifier, |name| {
        (name == "DATABASE_URL").then(|| host.url.clone())
    })
    .await;
    assert!(matches!(result, Err(StartError::Refused(_))));
    let saved = rig.bindings.current(&rig.source).await.unwrap();
    assert_eq!(saved.channels()[0].revision, humidity.revision);
}

#[tokio::test]
async fn a_restore_with_no_open_channel_does_not_turn_an_ordered_detector_into_a_local_one() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    // A restored inventory lacks its open assignments but still owns ordered work.
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query("update place_channels set retired_at=$1").bind(time(rig.at(-10))),
        execute
    )
    .unwrap();
    let settings = support::settings(&rig.db, test_support::catalog().to_path_buf());
    assert!(matches!(
        filament_service::start(&settings).await,
        Err(StartError::Refused(_))
    ));
    let enabled: bool = owner_sql!(
        &rig.db.pool,
        sqlx::query_scalar("select ordered_inputs from dryer_settings"),
        fetch_one
    )
    .unwrap();
    assert!(enabled);
}

#[tokio::test]
async fn pending_channel_temperatures_block_a_local_restart_but_a_completed_peak_survives() {
    let rig = Rig::new(false).await;
    let pool = &rig.db.pool;
    let sensor = rig.bind(Capability::Temperature).await;
    backdate(&rig).await;
    let timer = start_timer(pool, &rig.server.url).await;
    // Simulate a restored timer with a missing feed marker. Its pending
    // evidence still belongs to the ordered path even after detachment.
    owner_sql!(
        pool,
        sqlx::query(
            "insert into assisted_channel_temperatures
             (session_id, revision, observation_id, observed_seconds, observed_nanos, celsius)
             select id, $1, $2, $3, 0, 51 from dryer_sessions"
        )
        .bind(Uuid::from(sensor.revision))
        .bind(id::<Uuid>(71))
        .bind(rig.at(-5).timestamp()),
        execute
    )
    .unwrap();
    rig.edit(Capability::Temperature, Some(sensor.revision), false)
        .await
        .unwrap();
    owner_sql!(
        pool,
        sqlx::query("update dryer_sessions set ordered_start_submicro=null"),
        execute
    )
    .unwrap();
    let settings = support::settings(&rig.db, test_support::catalog().to_path_buf());
    assert!(matches!(
        filament_service::start(&settings).await,
        Err(StartError::Refused(_))
    ));
    // Restore the original timer and finish using the matching feed.
    owner_sql!(
        pool,
        sqlx::query("update dryer_sessions set ordered_start_submicro=0"),
        execute
    )
    .unwrap();
    let active = rig.sessions().await;
    assert_eq!(active[0]["id"], timer["id"]);
    assert_eq!(active[0]["peak_temperature_celsius"], 51.);
    finish_timer(&rig.server.url, &active[0]).await;
    drop(rig.server);
    let (_listener, _router) = filament_service::start(&settings).await.unwrap();
    let witness: f64 = owner_sql!(
        pool,
        sqlx::query_scalar("select celsius from assisted_channel_temperatures"),
        fetch_one
    )
    .unwrap();
    assert_eq!(witness, 51.);
}

#[tokio::test]
async fn ordered_registration_cannot_skip_local_samples_even_when_settings_claim_ordered() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let pool = &rig.db.pool;
    owner_sql!(
        pool,
        |time| sqlx::query(
            "insert into dryer_samples(place_id, at, meter, watts) values ($1,$2,$3,70)"
        )
        .bind(id::<Uuid>(4))
        .bind(time(rig.at(-15)))
        .bind(id::<Uuid>(90)),
        execute
    )
    .unwrap();
    assert!(matches!(
        ordered(pool, &rig.observations).await,
        Err(StartError::Refused(_))
    ));
    let meter: Uuid = owner_sql!(
        pool,
        sqlx::query_scalar("select meter from dryer_samples"),
        fetch_one
    )
    .unwrap();
    assert_eq!(meter, id::<Uuid>(90));
}
