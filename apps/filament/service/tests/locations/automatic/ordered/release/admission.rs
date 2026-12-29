//! Only admission uses Supervisor. An independent measurement source needs
//! neither its credentials nor a Home Assistant connection in the Host.

use super::*;
use crate::{place_devices::fixture, sensors::Sensors};
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, WebSocketUpgrade},
    routing::get,
};
use prism3d_host::{Host, LocalIdentity, Product};
use prism3d_identity::ingress::{Ingress, SUPERVISOR};
use reqwest::Client;
use std::net::SocketAddr;

pub(in crate::automatic::ordered) fn from_supervisor(router: Router) -> Router {
    router.layer(Extension(ConnectInfo(SocketAddr::from((SUPERVISOR, 8080)))))
}

async fn supervisor(
    active: Arc<AtomicBool>,
) -> (
    Ingress,
    JoinHandle<Result<(), filament_service::StartError>>,
) {
    let socket = get(move |ws: WebSocketUpgrade| async move {
        ws.on_upgrade(move |socket| async move {
            Sensors::default()
                .serve(socket, "fixture", || {
                    json!([{
                        "id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "name":"Admin",
                        "is_owner":false,"system_generated":false,
                        "is_active":active.load(Ordering::SeqCst),"group_ids":["system-admin"]
                    }])
                })
                .await;
        })
    });
    let router = Router::new()
        .route(
            "/info",
            get(|| async { Json(json!({"result":"ok","data":{"supervisor":"2026.12.4"}})) }),
        )
        .route("/core/websocket", socket);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ingress = Ingress::fixture(listener.local_addr().unwrap().port());
    (
        ingress,
        tokio::spawn(filament_service::serve(listener, router)),
    )
}

async fn database() -> test_support::HostDatabase {
    match support::database::selected_engine() {
        filament_service::Engine::Sqlite => test_support::HostDatabase::start_sqlite().await,
        filament_service::Engine::Postgres => test_support::HostDatabase::start_postgres().await,
    }
}

async fn publish_cycle(rig: &Rig) -> PlaceMonitor {
    // Keep the worker clock in the trace. If it catches up after just the
    // first reading, the real 90-second silence limit must not expire it.
    *rig.server.clock.lock().unwrap() = rig.at(-300);
    *rig.server.fault.lock().unwrap() = None;
    // No request, graph selection or wake is needed to project the visits.
    rig.peer.report(Point {
        at: rig.at(-380),
        watts: Some(50.),
        kwh: 1.,
    });
    let monitor = rig.monitor();
    let running = monitor.running().unwrap();
    let mut reports = running.reports();
    publication::accepted(&mut reports).await;
    rig.wait(1, false).await;
    for (second, watts, kwh) in [(-370, 55., 1.), (-320, 0., 1.125), (-300, 0., 1.25)] {
        rig.peer.report(Point {
            at: rig.at(second),
            watts: Some(watts),
            kwh,
        });
        running.changed();
        publication::accepted(&mut reports).await;
    }
    rig.wait(4, false).await;
    monitor
}

async fn record(mode: Mode, admission: MonitorAdmission, client: &Client) -> Rig {
    let rig = Rig::using(mode == Mode::Bundled, Some((mode, admission))).await;
    rig.bind(Capability::Power).await;
    rig.bind(Capability::Energy).await;
    rig.configure_as(client).await;
    visits(&rig).await;
    let mut monitor = publish_cycle(&rig).await;
    let result = expect(client.get(&rig.server.url), 200).await;
    let session = &result["sessions"][0];
    assert_eq!(session["status"], "recorded");
    assert_eq!(session["energy_kwh"], 0.125);
    assert_eq!(session["ended_at"], json!(rig.at(-320)));
    assert_eq!(session["spools"].as_array().unwrap().len(), 2);
    *rig.server.capture.reduced.write().await = Some((Capability::Power, Sampling::Off));
    rig.wait(4, true).await;
    assert_eq!(
        expect(client.get(&rig.server.url), 200).await["input_review"],
        true
    );
    monitor.retire().await.unwrap();
    assert!(monitor.running().is_none());
    rig.peer.assert_no_commands();
    rig
}

#[tokio::test]
async fn workshop_and_standalone_mount_the_same_worker_under_local_sign_in() {
    for mode in [Mode::Bundled, Mode::Standalone] {
        let db = database().await;
        let host = Host {
            product: if mode == Mode::Bundled {
                Product::Prism3D
            } else {
                Product::Filament
            },
            pool: db.pool.clone(),
            grant_fences: Default::default(),
            session_key: Arc::new([7; 32]),
            public_url: "http://localhost".into(),
            providers: Arc::default(),
            hosted_approvals: None,
            http: Client::new(),
            web_index: None,
            login_index: None,
        };
        let identity = Arc::new(LocalIdentity::new(host.clone()));
        let _admin = fixture::person(&host, &identity, 10, "admin").await;
        let client = Client::builder()
            .default_headers(fixture::headers(&host, 10).await)
            .build()
            .unwrap();
        let admission = match mode {
            Mode::Bundled => MonitorAdmission::Workshop(host, identity),
            Mode::Standalone => MonitorAdmission::Standalone(host),
            Mode::HomeAssistant => unreachable!(),
        };
        let rig = record(mode, admission, &client).await;
        let spoof = workshop_client("admin")
            .delete(&rig.server.url)
            .send()
            .await
            .unwrap();
        assert_eq!(spoof.status(), 401);
        assert_eq!(rig.checkpoint().await, (4, true));
    }
}

#[tokio::test]
async fn supervisor_verification_is_independent_of_the_ordered_source_and_never_a_local_grant() {
    let db = database().await;
    let active = Arc::new(AtomicBool::new(true));
    let (verifier, task) = supervisor(active.clone()).await;
    let mut headers = axum::http::HeaderMap::new();
    for (key, value) in [
        ("x-remote-user-id", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        ("x-remote-user-groups", "system-admin"),
        ("x-ingress-path", "/api/hassio_ingress/Test-491"),
    ] {
        headers.insert(key, value.parse().unwrap());
    }
    let client = Client::builder().default_headers(headers).build().unwrap();
    let admission = MonitorAdmission::Supervisor(db.pool.clone(), verifier);
    let rig = record(Mode::HomeAssistant, admission, &client).await;
    active.store(false, Ordering::SeqCst);
    expect(client.get(&rig.server.url), 403).await;
    let refused = PlaceDevices::local(rig.db.pool.clone(), Mode::HomeAssistant, |_| {
        panic!("ingress cannot use a local permission fence")
    });
    assert_eq!(refused.err(), Some(DeviceError::Unavailable));
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}
