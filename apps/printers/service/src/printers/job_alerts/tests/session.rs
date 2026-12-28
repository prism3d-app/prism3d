use axum::{Json, Router, routing::get};
use tokio::sync::Notify;

use super::{events::save, photos::jpeg, *};
use crate::printers::{Cameras, Sessions};

#[derive(Default)]
struct Machine {
    completed: AtomicBool,
    camera_seen: Notify,
}

impl Machine {
    fn routes(self: &Arc<Self>) -> Router {
        let printer = self.clone();
        let camera = self.clone();
        Router::new()
            .route("/printer/objects/query", get(move || async move {
                let (state, progress) = if printer.completed.load(Ordering::SeqCst) { ("complete", 1.0) } else { ("printing", 0.98) };
                Json(json!({"result":{"status":{
                    "print_stats":{"state":state,"filename":"fixture.gcode","filament_used":120},
                    "virtual_sdcard":{"progress":progress}
                }}}))
            }))
            .route("/server/history/list", get(|| async {
                Json(json!({"result":{"jobs":[{
                    "job_id":"native-001","filename":"fixture.gcode","status":"in_progress"
                }]}}))
            }))
            .route("/still", get(move || async move {
                camera.camera_seen.notify_one();
                ([(axum::http::header::CONTENT_TYPE, "image/jpeg")], jpeg())
            }))
    }
}

#[tokio::test]
async fn the_live_session_attaches_its_own_finish_frame_to_a_successful_print() {
    let db = Database::new().await;
    let mut policy = store::read(&db.pool).await.unwrap();
    policy.destinations = vec![selection(1)];
    policy.photos = vec![selection(1)];
    policy.finished = Some("C/{printer}".into());
    save(&db.pool, policy).await;
    let machine = Arc::new(Machine::default());
    let (address, peer) = listener(machine.routes()).await;
    let fixture: std::net::SocketAddr = address.strip_prefix("http://").unwrap().parse().unwrap();
    let snapshot = format!("http://camera.invalid:{}/still", fixture.port());
    let printer = Uuid::new_v4();
    let row = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "protocol", "address", "snapshot_url"])
        .values_panic([
            Expr::val(printer),
            Expr::val("Bench"),
            Expr::val("moonraker"),
            Expr::val(&address),
            Expr::val(snapshot),
        ])
        .take();
    query_pool!(&db.pool, row, query_with, execute).unwrap();
    let cameras = Cameras::with_fixture(Duration::ZERO, fixture);
    let sessions = Sessions::new(Duration::from_millis(30))
        .photographing_every(Duration::from_millis(40))
        .seeing(cameras.clone());
    let equipment = Equipment {
        sessions,
        cameras,
        filaments: Arc::default(),
    };
    let provider = Arc::default();
    let Sender { host, grant } = registration(&provider);
    let runtime = test_runtime(&db.pool, Arc::default(), equipment)
        .await
        .with_job_alerts(host, grant);
    runtime.resume().await.unwrap();
    timeout(Duration::from_secs(12), async {
        // Start of the third relay proves a previous frame was collected
        // after the observation journal knew the exact job.
        for _ in 0..3 {
            machine.camera_seen.notified().await;
        }
        machine.completed.store(true, Ordering::SeqCst);
        provider.arrived.notified().await;
    })
    .await
    .unwrap();
    let finish = event(&db.pool, "finished").await;
    let sent = provider.sent.lock().unwrap().clone();
    assert_eq!(sent, [(finish, target(1), "C/Bench".into())]);
    let frame = provider.attached.lock().unwrap()[0].2.clone();
    let decoded = image::load_from_memory(&frame).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (19, 13));
    assert!(
        runtime
            .sessions()
            .finish_photos()
            .shown(printer, Some("fixture.gcode"))
            .is_some()
    );
    runtime.sessions().stop(printer);
    peer.abort();
}
