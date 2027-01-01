//! No Host, Production, Filament or Projects implementation is linked here.

use std::sync::atomic::{AtomicBool, Ordering};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    http::{HeaderMap, StatusCode},
    routing::get,
};
use prism3d_contracts::host::{
    configuration_v1::{
        SourceConfiguration as Configuration, SourceError, SourceGrant, SourceHold, SourceVersion,
        bind_source_configuration,
    },
    identity_v1::{
        Action, AdmissionTarget, Caller, Identity, IdentityError, ProfileId, bind_caller_audience,
    },
};
use sea_query::{Expr, ExprTrait, Order, Query};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::permissions::{Access, Authority, Decision, GrantHold, SessionCaller};
use crate::{
    Cameras, Equipment, Ports, PowerProvider, PowerSource, Runtime, Sessions, SourceConfiguration,
    database::{Pool, now, query_pool},
    test_database::Database,
};

#[derive(Default)]
pub(crate) struct IdentityFixture {
    pub(crate) denied: AtomicBool,
    pub(crate) admin: AtomicBool,
    pub(crate) verified_session: AtomicBool,
    profile: Uuid,
    preference_admission: Option<Result<ProfileId, IdentityError>>,
}

type Answer<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

impl Identity for IdentityFixture {
    fn admit<'a>(
        &'a self,
        _: &'a Caller,
        _: AdmissionTarget,
    ) -> Answer<'a, Result<ProfileId, IdentityError>> {
        Box::pin(async {
            self.preference_admission
                .unwrap_or(Err(IdentityError::NotAdmitted))
        })
    }

    fn authorize<'a>(
        &'a self,
        _: &'a Caller,
        _: Action,
    ) -> Answer<'a, Result<ProfileId, IdentityError>> {
        Box::pin(async { Err(IdentityError::Forbidden) })
    }
}

impl Authority for IdentityFixture {
    fn current<'a>(&'a self, _: &'a HeaderMap) -> Decision<'a, Option<Access>> {
        Box::pin(async {
            let access = if self.admin.load(Ordering::SeqCst) {
                Access::Admin {
                    profile: self.profile,
                    version: 0,
                }
            } else {
                Access::User {
                    profile: self.profile,
                    version: 0,
                    printer_ids: Some(vec![]),
                }
            };
            Ok((!self.denied.load(Ordering::SeqCst)).then_some(access))
        })
    }

    fn session<'a>(&'a self, _: &'a HeaderMap) -> Decision<'a, Option<(Caller, ProfileId)>> {
        Box::pin(async {
            let verified =
                self.verified_session.load(Ordering::SeqCst) || self.preference_admission.is_some();
            Ok((verified && !self.denied.load(Ordering::SeqCst)).then(|| {
                let (issuer, _) = bind_caller_audience();
                (issuer.issue(()), self.profile.into())
            }))
        })
    }

    fn hold<'a>(
        &'a self,
        _: &'a Caller,
        actions: &'a [Action],
    ) -> Decision<'a, Option<(Access, GrantHold)>> {
        Box::pin(async move {
            Ok(self
                .current(&HeaderMap::new())
                .await?
                .filter(|access| access.is_admin() || actions == [Action::MaintainInventory])
                .map(|access| (access, GrantHold::new(()))))
        })
    }

    fn recheck<'a>(
        &'a self,
        headers: &'a HeaderMap,
        action: Action,
    ) -> Decision<'a, Option<GrantHold>> {
        Box::pin(async move {
            Ok((action == Action::Administer
                && self
                    .current(headers)
                    .await?
                    .is_some_and(|access| access.is_admin()))
            .then(|| GrantHold::new(())))
        })
    }
}

impl IdentityFixture {
    pub(crate) fn for_profile(profile: Uuid) -> Self {
        Self {
            profile,
            ..Self::default()
        }
    }

    pub(crate) fn caller(self: &Arc<Self>) -> SessionCaller {
        let (issuer, _) = bind_caller_audience();
        SessionCaller {
            authority: self.clone(),
            caller: issuer.issue(()),
            profile_id: self.profile.into(),
        }
    }
}

struct NoSource;

impl Configuration for NoSource {
    fn current_source<'a>(
        &'a self,
        _: &'a SourceGrant,
    ) -> Answer<'a, Result<Option<SourceVersion>, SourceError>> {
        Box::pin(async { Ok(None) })
    }

    fn hold_source<'a>(
        &'a self,
        _: &'a SourceGrant,
        _: SourceVersion,
    ) -> Answer<'a, Result<SourceHold, SourceError>> {
        Box::pin(async { Err(SourceError::Changed) })
    }
}

impl PowerProvider for NoSource {
    fn load(&self) -> Decision<'_, Option<PowerSource>> {
        Box::pin(async { Ok(None) })
    }
}

pub(crate) async fn listener(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    (format!("http://{addr}"), task)
}

pub(crate) async fn test_runtime(
    pool: &Pool,
    identity: Arc<IdentityFixture>,
    equipment: Equipment,
) -> Runtime {
    Runtime::initialize(test_ports(pool, identity), equipment)
        .await
        .unwrap()
}

pub(crate) fn test_ports(pool: &Pool, identity: Arc<IdentityFixture>) -> Ports {
    let (grant, _) = bind_source_configuration();
    Ports {
        pool: pool.clone(),
        identity,
        source_configuration: SourceConfiguration::new(Arc::new(NoSource), grant),
        power_provider: Arc::new(NoSource),
        http: reqwest::Client::new(),
    }
}

async fn configured_runtime(pool: &Pool, identity: Arc<IdentityFixture>) -> Runtime {
    let catalog = tempfile::tempdir().unwrap();
    let equipment = Equipment::configured(catalog.path(), "off").unwrap();
    test_runtime(pool, identity, equipment).await
}

#[tokio::test]
async fn private_routes_refuse_spoofed_identity_before_parsing_input() {
    let db = Database::new().await;
    let identity = Arc::new(IdentityFixture::default());
    identity.denied.store(true, Ordering::SeqCst);
    let runtime = configured_runtime(&db.pool, identity).await;
    let (url, server) = listener(runtime.routes()).await;
    let client = reqwest::Client::new();
    for request in [
        client.get(format!("{url}/api/printer-models")),
        client.get(format!("{url}/api/printers/invalid/camera/stream")),
        client.get(format!("{url}/api/printers/invalid/camera/mjpeg")),
        client.get(format!("{url}/api/printers/invalid/finish-photo")),
        client.post(format!("{url}/api/printers/invalid/controls")),
        client.put(format!("{url}/api/printers/display-preference")),
        client.put(format!("{url}/api/printers/camera-preferences")),
    ] {
        let response = request
            .header("X-Prism3D-Profile", Uuid::new_v4().to_string())
            .header("X-Prism3D-Role", "admin")
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::UNAUTHORIZED,
            "{}",
            response.url()
        );
    }
    server.abort();
}

#[tokio::test]
async fn preferences_require_the_same_profile_at_the_second_check() {
    let db = Database::new().await;
    for (admission, status) in [
        (Ok(Uuid::from_u128(1).into()), StatusCode::UNAUTHORIZED),
        (Err(IdentityError::NotAdmitted), StatusCode::UNAUTHORIZED),
        (
            Err(IdentityError::Unavailable),
            StatusCode::SERVICE_UNAVAILABLE,
        ),
    ] {
        let identity = Arc::new(IdentityFixture {
            preference_admission: Some(admission),
            ..IdentityFixture::default()
        });
        let runtime = configured_runtime(&db.pool, identity).await;
        let (url, server) = listener(runtime.routes()).await;
        let response = reqwest::Client::new()
            .put(format!("{url}/api/printers/display-preference"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        server.abort();
    }
}

#[tokio::test]
async fn machines_migrate_twice_without_host_or_production_schema() {
    let db = Database::new().await;
    db.pool.migrate().await.unwrap();
    let statement = Query::select()
        .column("description")
        .from("_sqlx_migrations")
        .and_where(Expr::col("success").eq(true))
        .order_by("version", Order::Asc)
        .take();
    let history: Vec<String> =
        query_pool!(&db.pool, statement, query_scalar_with, fetch_all).unwrap();
    assert_eq!(
        history,
        [
            "machines",
            "change journal",
            "clip storage",
            "clip retirement",
            "clip tiering",
            "history bindings",
            "power assignments",
            "job alerts",
            "power labels",
            "terminal jobs",
            "power alerts",
            "job photo alerts",
            "plate check alerts",
            "maintenance log",
            "maintenance calendar",
            "printer hours",
            "maintenance hour schedules",
            "recommended maintenance",
            "parts inventory",
            "part purchase orders",
            "maintenance part use",
            "individual parts",
            "supplies",
        ]
    );
    let tables: Vec<String> = match &db.pool {
        Pool::Postgres(pool) => {
            sqlx::query_scalar("select tablename::text from pg_tables where schemaname = 'public'")
                .fetch_all(pool)
                .await
                .unwrap()
        }
        Pool::Sqlite(pool) => {
            sqlx::query_scalar("select name from sqlite_schema where type = 'table'")
                .fetch_all(pool)
                .await
                .unwrap()
        }
    };
    assert!(tables.iter().any(|name| name == "printers"));
    assert!(tables.iter().any(|name| name == "printer_change_outbox"));
    assert!(tables.iter().any(|name| name == "printer_supplies"));
    assert!(tables.iter().any(|name| name == "printer_supply_movements"));
    assert!(tables.iter().any(|name| name == "printer_supply_orders"));
    assert!(
        tables
            .iter()
            .any(|name| name == "printer_supply_order_lines")
    );
    assert!(tables.iter().any(|name| name == "printer_individual_parts"));
    assert!(
        tables
            .iter()
            .any(|name| name == "printer_individual_part_moves")
    );
    assert!(tables.iter().any(|name| name == "power_alert_policy"));
    assert!(tables.iter().any(|name| name == "power_alert_outbox"));
    assert!(!tables.iter().any(|name| matches!(
        name.as_str(),
        "profiles" | "home_assistant_connection" | "production_queue" | "spools" | "projects"
    )));
    let statement = Query::select()
        .expr(Expr::col("threshold").cast_as("text"))
        .from("print_recording_policy")
        .take();
    let threshold: String = query_pool!(&db.pool, statement, query_scalar_with, fetch_one).unwrap();
    assert_eq!(threshold, "first_flow");
}

#[tokio::test]
async fn filament_invalidations_reach_the_workshop_only_until_access_is_revoked() {
    let fixture = Database::new().await;
    let identity = Arc::new(IdentityFixture::default());
    let runtime = configured_runtime(&fixture.pool, identity.clone()).await;
    let (url, server) = listener(runtime.routes()).await;
    let endpoint = format!("{url}/api/printers/events");
    let mut stream = reqwest::get(&endpoint).await.unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    assert_eq!(stream.headers()["cache-control"], "private, no-store");
    runtime.invalidate_filament_view();
    let frame = tokio::time::timeout(Duration::from_secs(5), first_workshop_event(&mut stream))
        .await
        .unwrap();
    assert_eq!(frame, "event: filament\ndata: {}");
    identity.denied.store(true, Ordering::SeqCst);
    runtime.invalidate_filament_view();
    let end = tokio::time::timeout(Duration::from_secs(5), stream.chunk())
        .await
        .unwrap();
    assert_eq!(end.unwrap(), None);
    let reconnect = reqwest::get(&endpoint).await.unwrap();
    assert_eq!(reconnect.status(), StatusCode::UNAUTHORIZED);
    server.abort();
}

async fn first_workshop_event(stream: &mut reqwest::Response) -> String {
    let mut received = Vec::new();
    loop {
        received.extend_from_slice(&stream.chunk().await.unwrap().unwrap());
        // Skip the opening comment. HTTP chunks need not align with SSE frames.
        let frames = std::str::from_utf8(&received).unwrap();
        if let Some((_, event)) = frames.split_once("\n\n")
            && let Some((frame, _)) = event.split_once("\n\n")
        {
            return frame.to_owned();
        }
    }
}

#[tokio::test]
async fn the_release_can_mount_an_html_workshop_fallback_separately_from_the_api() {
    let fixture = Database::new().await;
    let runtime = configured_runtime(&fixture.pool, Arc::default()).await;
    let (address, server) = listener(
        runtime
            .routes()
            .route("/workshop", runtime.workshop_fallback()),
    )
    .await;
    let response = reqwest::get(format!("{address}/workshop")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[axum::http::header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    server.abort();
}

#[tokio::test]
async fn the_runtime_worker_marks_a_closed_capture_with_no_frames_as_failed() {
    let fixture = Database::new().await;
    let pool = &fixture.pool;
    let runtime = configured_runtime(pool, Arc::default()).await;
    let job = Uuid::new_v4();
    let clip = Uuid::new_v4();
    let statement = Query::insert()
        .into_table("jobs")
        .columns(["id", "ended_at"])
        .values_panic([job.into(), now(pool.engine())])
        .take();
    query_pool!(pool, statement, query_with, execute).unwrap();
    let statement = Query::insert()
        .into_table("timelapses")
        .columns([
            "id",
            "job_id",
            "printer_id",
            "printer_name",
            "name",
            "kind",
            "state",
        ])
        .values_panic([
            clip.into(),
            job.into(),
            Uuid::new_v4().into(),
            "Fixture".into(),
            "Part".into(),
            "layers".into(),
            "capturing".into(),
        ])
        .take();
    query_pool!(pool, statement, query_with, execute).unwrap();
    let worker = tokio::spawn(async move { runtime.run_timelapses().await });
    let (state, video) = tokio::time::timeout(Duration::from_secs(5), capture_state(pool, clip))
        .await
        .unwrap();
    assert_eq!((state.as_str(), video), ("failed", None));
    pool.close().await;
    worker.await.unwrap();
}

async fn capture_state(pool: &Pool, clip: Uuid) -> (String, Option<Vec<u8>>) {
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    let statement = Query::select()
        .from("timelapses")
        .columns(["state", "video"])
        .and_where(Expr::col("id").eq(clip))
        .take();
    loop {
        tick.tick().await;
        let (state, video): (String, Option<Vec<u8>>) =
            query_pool!(pool, statement, query_as_with, fetch_one).unwrap();
        if !matches!(state.as_str(), "capturing" | "processing") {
            return (state, video);
        }
    }
}

#[tokio::test]
async fn printer_starts_polls_saved_equipment_and_serves_without_any_other_service() {
    let fixture = Database::new().await;
    let peer = Router::new().route("/printer/objects/query", get(|| async {
        Json(json!({"result":{"status":{"print_stats":{"state":"printing","filename":"fixture.gcode"}}}}))
    }));
    let (peer_url, peer) = listener(peer).await;
    let id = Uuid::new_v4();
    let statement = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "protocol", "address", "status"])
        .values_panic([
            id.into(),
            "Fixture".into(),
            "moonraker".into(),
            peer_url.into(),
            "unavailable".into(),
        ])
        .take();
    query_pool!(&fixture.pool, statement, query_with, execute).unwrap();
    let identity = Arc::new(IdentityFixture::default());
    let runtime = test_runtime(
        &fixture.pool,
        identity.clone(),
        Equipment {
            sessions: Sessions::new(Duration::from_millis(50)),
            cameras: Cameras::new(Duration::from_secs(10)),
            filaments: Arc::default(),
        },
    )
    .await;
    let mut material_wakes = runtime.sessions().material_wakes();
    runtime.resume().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), material_wakes.changed())
        .await
        .expect("committed equipment status wakes material readers")
        .unwrap();
    use prism3d_contracts::machines::materials_v1::{
        ActivePrint, MaterialsReader, bind_filament_materials,
    };
    let (grant, access) = bind_filament_materials();
    let owner = crate::MaterialsPort::new(fixture.pool.clone(), access);
    assert_eq!(
        owner.current(&grant).await.unwrap()[0].active_print,
        Some(ActivePrint::Printing)
    );
    let (service, server) = listener(runtime.routes()).await;
    let fleet = format!("{service}/api/printers");
    let printer = tokio::time::timeout(Duration::from_secs(10), printing(&fleet))
        .await
        .expect("saved printer reached loopback status");
    assert_eq!(printer["status"], "connected");
    assert_eq!(printer["id"], id.to_string());
    assert_eq!(
        reqwest::get(format!("{service}/api/session/profile"))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    identity.denied.store(true, Ordering::SeqCst);
    assert_eq!(
        reqwest::get(&fleet).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    runtime.sessions().stop(id);
    server.abort();
    peer.abort();
}

async fn printing(fleet: &str) -> Value {
    loop {
        let printers: Vec<Value> = reqwest::get(fleet)
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(printers.len(), 1);
        let printer = printers.into_iter().next().unwrap();
        if printer["job_state"] == "printing" {
            return printer;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
