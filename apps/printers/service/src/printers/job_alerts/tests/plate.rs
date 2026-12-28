use axum::{Router, http::header, routing::get};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{Rgb, RgbImage, codecs::jpeg::JpegEncoder};
use sqlx::types::chrono::DateTime;
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

use super::{
    events::{machine, save},
    *,
};
use crate::printers::{Cameras, bambu, plate_check, store as printers};

const AREA: [[f32; 2]; 4] = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];

fn scene(width: u32, color: impl Fn(u32, u32) -> Rgb<u8>) -> Vec<u8> {
    let mut jpeg = vec![];
    JpegEncoder::new(&mut jpeg)
        .encode_image(&RgbImage::from_fn(width, 200, color))
        .unwrap();
    jpeg
}

fn empty(_: u32, y: u32) -> Rgb<u8> {
    Rgb([60 + u8::try_from(y / 4).unwrap(); 3])
}

fn obstruction() -> Vec<u8> {
    scene(320, |x, y| {
        if (110..158).contains(&x) && (70..110).contains(&y) {
            Rgb([240, 70, 20])
        } else {
            empty(x, y)
        }
    })
}

fn preparation_obstruction() -> Vec<u8> {
    scene(320, |x, y| {
        if (200..248).contains(&x) && (70..110).contains(&y) {
            Rgb([25, 75, 225])
        } else {
            empty(x, y)
        }
    })
}

fn frame_pixels(jpeg: &[u8], x: u32, y: u32, expected: [u8; 3]) {
    let image = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)
        .unwrap()
        .to_rgb8();
    assert_eq!(image.dimensions(), (320, 200));
    let actual = image.get_pixel(x, y).0;
    // The original scene is known independently of the comparison and the
    // expected interior color tolerates JPEG quantization.
    assert!(
        actual
            .into_iter()
            .zip(expected)
            .all(|(a, b)| a.abs_diff(b) < 8),
        "{actual:?}"
    );
}

struct Fixture {
    db: Database,
    printer: Uuid,
    revision: Value,
    url: String,
    client: reqwest::Client,
    identity: Arc<IdentityFixture>,
    provider: Arc<Provider>,
    sender: Arc<Sender>,
    cameras: Cameras,
    photos: photo::Photos,
    requests: mpsc::UnboundedReceiver<oneshot::Sender<Vec<u8>>>,
    tasks: [JoinHandle<()>; 2],
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl Fixture {
    async fn new() -> Self {
        let db = Database::new().await;
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let (capture, requests) = mpsc::unbounded_channel();
        let relay = Router::new().route(
            "/still.jpg",
            get(move || {
                let (answer, wait) = oneshot::channel();
                capture.send(answer).unwrap();
                async move {
                    (
                        [(header::CONTENT_TYPE, "image/jpeg")],
                        wait.await.unwrap_or_default(),
                    )
                }
            }),
        );
        let camera_task = tokio::spawn(async move { axum::serve(socket, relay).await.unwrap() });
        let cameras = Cameras::with_fixture(Duration::ZERO, addr);
        let camera_url = format!("http://camera.invalid:{}/still.jpg", addr.port());
        let printer = machine(&db.pool, Some(&camera_url)).await;
        let identity = Arc::new(IdentityFixture::default());
        identity.admin.store(true, Ordering::SeqCst);
        identity.verified_session.store(true, Ordering::SeqCst);
        let equipment_dir = tempfile::tempdir().unwrap();
        let equipment = Equipment::configured(equipment_dir.path(), "off").unwrap();
        let mut runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
        runtime.0.cameras = cameras.clone();
        let photos = runtime.sessions().alert_photos();
        let provider = Arc::default();
        let sender = Arc::new(registration(&provider));
        // Drive the real outbox worker deterministically after each fence edit.
        runtime.0.job_alerts = Some(Arc::new(Alerts {
            sender: sender.clone(),
            task: tokio::spawn(std::future::pending()),
        }));
        let (base, http_task) = listener(runtime.routes()).await;
        let url = format!("{base}/api/printers/{printer}/plate-check");
        let client = reqwest::Client::new();
        let revision = client
            .get(&url)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["revision"]
            .clone();
        let mut fixture = Self {
            db,
            printer,
            revision,
            url,
            identity,
            client,
            provider,
            sender,
            cameras,
            photos,
            requests,
            tasks: [camera_task, http_task],
        };
        let preview = fixture.capture("preview", scene(320, empty)).await;
        fixture.edit(json!({"action":"add", "name":"Empty", "area":AREA, "confirmed":true, "token": preview["token"]})).await;
        fixture
    }

    fn pool(&self) -> &Pool {
        &self.db.pool
    }

    async fn edit(&mut self, mut edit: Value) {
        edit["revision"] = self.revision.clone();
        let answer = self
            .client
            .post(&self.url)
            .json(&edit)
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), 200);
        self.revision = answer.json::<Value>().await.unwrap()["revision"].clone();
    }

    fn request(&self, action: &str) -> reqwest::RequestBuilder {
        self.client
            .post(&self.url)
            .json(&json!({"action":action, "revision":self.revision}))
    }

    async fn reply(&mut self) -> oneshot::Sender<Vec<u8>> {
        timeout(Duration::from_secs(7), self.requests.recv())
            .await
            .unwrap()
            .unwrap()
    }

    async fn capture(&mut self, action: &str, jpeg: Vec<u8>) -> Value {
        let request = self.request(action).send();
        let (response, ()) =
            tokio::join!(request, async { self.reply().await.send(jpeg).unwrap() });
        let response = response.unwrap();
        assert_eq!(response.status(), 200);
        response.json().await.unwrap()
    }

    async fn policy(&self, enabled: bool, targets: &[u128], photos: bool) {
        let mut policy = store::read(self.pool()).await.unwrap();
        policy.destinations = targets.iter().copied().map(selection).collect();
        policy.plate_check_enabled = enabled;
        policy.photos = if photos { vec![selection(1)] } else { vec![] };
        save(self.pool(), policy).await;
    }

    async fn queued(&self) -> Vec<store::Pending> {
        store::next_batch(self.pool(), Some(store::Lane::Plate))
            .await
            .unwrap()
    }

    async fn dispatch(&self, rows: &[store::Pending], photos: &photo::Photos) -> bool {
        let capture = worker::Capture {
            photos,
            cameras: &self.cameras,
        };
        worker::dispatch(self.pool(), &self.sender, rows, Some(&capture))
            .await
            .unwrap()
    }

    async fn no_delivery(&self) {
        let queued = self.queued().await;
        assert_eq!(queued.len(), 0);
        assert!(self.provider.sent.lock().unwrap().is_empty());
        assert!(self.provider.attached.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn manual_check_uses_the_comparison_frame_only_for_its_exact_photo_recipient() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1, 2], true).await;
    let response = f.capture("check", obstruction()).await;
    assert_eq!(response["verdict"], "change");
    let image = STANDARD
        .decode(
            response["image"]
                .as_str()
                .unwrap()
                .strip_prefix("data:image/jpeg;base64,")
                .unwrap(),
        )
        .unwrap();
    frame_pixels(&image, 134, 90, [240, 70, 20]);
    let rows = f.queued().await;
    assert_eq!(rows.len(), 2);
    let action = rows[0].event_id.into();
    let _ = tokio::join!(f.dispatch(&rows, &f.photos), f.dispatch(&rows, &f.photos));
    assert_eq!(f.queued().await.len(), 0);
    let mut delivered: Vec<_> = f
        .provider
        .sent
        .lock()
        .unwrap()
        .iter()
        .map(|(action, target, _)| (*action, *target))
        .collect();
    delivered.sort_by_key(|(_, target)| Uuid::from(target.id));
    assert_eq!(delivered, [(action, target(1)), (action, target(2))]);
    assert_eq!(
        *f.provider.attached.lock().unwrap(),
        [(action, target(1), image)]
    );
    let printer = printers::printer(f.pool(), f.printer)
        .await
        .unwrap()
        .unwrap();
    assert!(!printer.plate_cleared);
    assert!(printer.preparation_result.is_none());
}

#[tokio::test]
async fn an_unreadable_alert_policy_does_not_hide_a_valid_manual_advisory() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    let update = Query::update()
        .table("job_alert_policy")
        .value("photos", crate::postgres::json(json!([{}])).unwrap())
        .take();
    query_pool!(f.pool(), update, query_with, execute).unwrap();
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    f.no_delivery().await;
}

#[tokio::test]
async fn comparing_without_the_event_opt_in_is_only_an_advisory() {
    let mut f = Fixture::new().await;
    f.policy(false, &[1], true).await;
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    f.no_delivery().await;
}

#[tokio::test]
async fn plate_preview_and_non_obstructions_never_queue_an_alert() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    assert!(f.capture("preview", obstruction()).await["token"].is_string());
    f.no_delivery().await;
    let shifted = scene(320, |x, y| {
        if x > 112 {
            Rgb([240, 70, 20])
        } else {
            empty(x, y)
        }
    });
    for (frame, expected) in [
        (scene(320, empty), "match"),
        (scene(200, empty), "proportions"),
        (scene(320, |_, _| Rgb([0; 3])), "lighting"),
        (shifted, "alignment"),
    ] {
        assert_eq!(f.capture("check", frame).await["verdict"], expected);
        f.no_delivery().await;
    }
}

#[tokio::test]
async fn a_frame_too_small_to_inspect_does_not_fall_back_to_a_text_alert() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1, 2], true).await;
    let request = f.request("check").send();
    let (response, ()) = tokio::join!(request, async {
        f.reply().await.send(scene(60, empty)).unwrap();
    });
    assert_eq!(response.unwrap().status(), 502);
    f.no_delivery().await;
}

#[tokio::test]
async fn revoking_the_manual_callers_admin_grant_during_capture_hides_pixels_and_sends_nothing() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    let request = f.request("check").send();
    let (result, ()) = tokio::join!(request, async {
        let respond = f.reply().await;
        f.identity.admin.store(false, Ordering::SeqCst);
        respond.send(obstruction()).unwrap();
    });
    assert_eq!(result.unwrap().status(), 403);
    f.no_delivery().await;
}

#[tokio::test]
async fn revoking_the_manual_callers_admin_grant_after_comparison_stops_all_delivery() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1, 2], true).await;
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    let rows = f.queued().await;
    assert_eq!(rows.len(), 2);
    f.identity.admin.store(false, Ordering::SeqCst);
    assert!(f.dispatch(&rows, &f.photos).await);
    f.no_delivery().await;
}

#[tokio::test]
async fn changing_the_recipient_policy_during_capture_cannot_send_the_late_frame() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    let request = f.request("check").send();
    let (result, ()) = tokio::join!(request, async {
        let respond = f.reply().await;
        f.policy(true, &[2], false).await;
        respond.send(obstruction()).unwrap();
    });
    assert_eq!(
        result.unwrap().json::<Value>().await.unwrap()["verdict"],
        "change"
    );
    f.no_delivery().await;
}

#[tokio::test]
async fn changing_the_recipient_selection_during_receipt_lookup_cannot_retarget_a_plate_alert() {
    let mut f = Fixture::new().await;
    f.policy(true, &[5], false).await;
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    let rows = f.queued().await;
    let flight = f.dispatch(&rows, &f.photos);
    let withdraw = async {
        f.provider.checking.notified().await;
        f.policy(true, &[2], false).await;
        f.provider.release.notify_one();
    };
    let (drained, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(flight, withdraw)
    })
    .await
    .unwrap();
    assert!(drained);
    f.no_delivery().await;
}

#[tokio::test]
async fn changing_the_outline_or_camera_rotation_after_comparison_cancels_the_alert() {
    for rotation in [false, true] {
        let mut f = Fixture::new().await;
        f.policy(true, &[1], true).await;
        assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
        let rows = f.queued().await;
        assert_eq!(rows.len(), 1);
        if rotation {
            let update = Query::update()
                .table("printers")
                .value("camera_rotation", 90_i16)
                .and_where(Expr::col("id").eq(f.printer))
                .take();
            query_pool!(f.pool(), update, query_with, execute).unwrap();
        } else {
            f.edit(json!({"action":"area", "area":[[0.2,0.2],[0.8,0.2],[0.8,0.8],[0.2,0.8]]}))
                .await;
        }
        assert!(f.dispatch(&rows, &f.photos).await);
        f.no_delivery().await;
    }
}

#[tokio::test]
async fn a_same_named_replacement_during_a_manual_check_does_not_inherit_its_alert() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    let printer = printers::connection(f.pool(), f.printer)
        .await
        .unwrap()
        .unwrap();
    let mut jobs = Jobs::new(f.printer);
    let initial = report_bambu(1, 1, 15);
    printers::record(f.pool(), &printer, &initial)
        .await
        .unwrap();
    jobs.observe(f.pool(), &initial).await.unwrap();
    let request = f.request("check").send();
    let (result, ()) = tokio::join!(request, async {
        let answer = f.reply().await;
        let replacement = report_bambu(2, 1, 20);
        printers::record(f.pool(), &printer, &replacement)
            .await
            .unwrap();
        jobs.observe(f.pool(), &replacement).await.unwrap();
        let job = jobs.alert_photo_job(&replacement).unwrap();
        f.photos.observe(f.printer, job, DateTime::UNIX_EPOCH, None);
        answer.send(obstruction()).unwrap();
    });
    assert_eq!(
        result.unwrap().json::<Value>().await.unwrap()["verdict"],
        "change"
    );
    f.no_delivery().await;
}

#[tokio::test]
async fn a_restart_discards_unclaimed_plate_alerts_and_reconciles_a_lost_acknowledgement() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    f.capture("check", obstruction()).await;
    let rows = f.queued().await;
    assert_eq!(rows.len(), 1);
    assert!(f.dispatch(&rows, &photo::Photos::default()).await);
    f.no_delivery().await;

    f.capture("check", obstruction()).await;
    f.provider.lost.store(true, Ordering::SeqCst);
    assert!(!f.dispatch(&f.queued().await, &f.photos).await);
    let claimed = f.queued().await;
    assert!(claimed[0].claimed);
    // A receipt ledger that no longer verifies this action still cannot
    // authorize the restored Machines claim to send again.
    let received = std::mem::take(&mut *f.provider.sent.lock().unwrap());
    assert_eq!(received.len(), 1);
    assert!(f.dispatch(&claimed, &photo::Photos::default()).await);
    assert!(f.provider.sent.lock().unwrap().is_empty());
    assert_eq!(f.provider.attached.lock().unwrap().len(), 1);
    assert!(f.queued().await.is_empty());
}

#[tokio::test]
async fn the_runtime_worker_delivers_a_fresh_plate_alert_without_opening_a_camera_again() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    let response = f.capture("check", obstruction()).await;
    assert_eq!(response["verdict"], "change");
    let worker = tokio::spawn(worker::run(
        f.pool().clone(),
        f.sender.clone(),
        f.photos.clone(),
        f.cameras.clone(),
    ));
    timeout(Duration::from_secs(5), f.provider.arrived.notified())
        .await
        .unwrap();
    worker.abort();
    assert_eq!(f.provider.attached.lock().unwrap().len(), 1);
    assert!(matches!(
        f.requests.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
}

fn report_bambu(native: u32, layer: u32, percent: u8) -> PrinterStatus {
    bambu::parse_report(&json!({"print":{
        "gcode_state":"RUNNING", "subtask_id":native, "subtask_name":"same",
        "layer_num":layer, "stg_cur":2, "mc_percent":percent
    }}))
}

#[tokio::test]
async fn only_one_bambu_preparation_alert_uses_the_inspected_frame_even_with_repeated_polls() {
    let mut f = Fixture::new().await;
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    f.policy(true, &[1], true).await;
    f.edit(json!({"action":"automatic","enabled":true})).await;
    let printer = printers::connection(f.pool(), f.printer)
        .await
        .unwrap()
        .unwrap();
    let mut jobs = Jobs::new(f.printer);
    let report = report_bambu(1, 0, 0);
    printers::record(f.pool(), &printer, &report).await.unwrap();
    jobs.observe(f.pool(), &report).await.unwrap();
    let (job, revision) = jobs.take_preparation().unwrap();
    f.photos.observe(f.printer, job, DateTime::UNIX_EPOCH, None);
    let attempt = || {
        plate_check::observe(
            f.pool(),
            &f.cameras,
            &f.photos.plate_checks,
            &printer,
            job,
            revision,
        )
    };
    let (first, duplicate) = (attempt(), attempt());
    f.reply().await.send(preparation_obstruction()).unwrap();
    first.await.unwrap();
    duplicate.await.unwrap();
    jobs.observe(f.pool(), &report).await.unwrap();
    assert!(jobs.take_preparation().is_none());
    assert_eq!(
        printers::printer(f.pool(), f.printer)
            .await
            .unwrap()
            .unwrap()
            .preparation_result
            .as_deref(),
        Some("change")
    );
    let rows = f.queued().await;
    assert_eq!(rows.len(), 1);
    assert!(f.dispatch(&rows, &f.photos).await);
    {
        let attached = f.provider.attached.lock().unwrap();
        let [(action, destination, image)] = attached.as_slice() else {
            panic!("expected exactly one preparation photo");
        };
        assert_eq!(
            (*action, *destination),
            (rows[0].event_id.into(), target(1))
        );
        frame_pixels(image, 224, 90, [25, 75, 225]);
        frame_pixels(image, 134, 90, [82; 3]);
    }
    assert!(matches!(
        f.requests.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
    assert_eq!(f.provider.sent.lock().unwrap().len(), 1);
    let mut restored = Jobs::new(f.printer);
    restored.observe(f.pool(), &report).await.unwrap();
    assert!(restored.take_preparation().is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn the_verdict_only_probe_cannot_publish_a_notification() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    f.edit(json!({"action":"automatic","enabled":true})).await;
    let context = Query::select()
        .column("bed_revision")
        .from("printers")
        .and_where(Expr::col("id").eq(f.printer))
        .take();
    let context: Uuid = query_pool!(f.pool(), context, query_scalar_with, fetch_one).unwrap();
    let mut tx = f.pool().begin().await.unwrap();
    let probe = plate_check::Probe::configured(&mut tx, f.printer)
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    let pool = f.pool().clone();
    let cameras = f.cameras.clone();
    let result = probe.run(&pool, &cameras, context);
    let (advisory, ()) = tokio::join!(result, async {
        f.reply().await.send(obstruction()).unwrap()
    });
    assert_eq!(advisory, plate_check::PlateAdvisory::Change);
    f.no_delivery().await;
}

#[tokio::test]
async fn a_late_bambu_frame_cannot_follow_a_same_named_replacement_job() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1], true).await;
    f.edit(json!({"action":"automatic","enabled":true})).await;
    let printer = printers::connection(f.pool(), f.printer)
        .await
        .unwrap()
        .unwrap();
    let mut jobs = Jobs::new(f.printer);
    let initial = report_bambu(1, 0, 0);
    printers::record(f.pool(), &printer, &initial)
        .await
        .unwrap();
    jobs.observe(f.pool(), &initial).await.unwrap();
    let (job, revision) = jobs.take_preparation().unwrap();
    let attempt = plate_check::observe(
        f.pool(),
        &f.cameras,
        &f.photos.plate_checks,
        &printer,
        job,
        revision,
    );
    let answer = f.reply().await;
    let replacement = report_bambu(2, 1, 20);
    printers::record(f.pool(), &printer, &replacement)
        .await
        .unwrap();
    jobs.observe(f.pool(), &replacement).await.unwrap();
    answer.send(obstruction()).unwrap();
    attempt.await.unwrap();
    assert!(
        printers::printer(f.pool(), f.printer)
            .await
            .unwrap()
            .unwrap()
            .preparation_result
            .is_none()
    );
    f.no_delivery().await;
}

#[tokio::test]
async fn a_stalled_plate_recipient_cannot_hold_up_another_printers_progress() {
    let mut f = Fixture::new().await;
    f.policy(true, &[1, 4], false).await;
    let mut policy = store::read(f.pool()).await.unwrap();
    policy.progress.milestones_enabled = true;
    save(f.pool(), policy).await;
    assert_eq!(f.capture("check", obstruction()).await["verdict"], "change");
    let plate = f.queued().await[0].event_id.into();
    let sending = worker::run(
        f.pool().clone(),
        f.sender.clone(),
        f.photos.clone(),
        f.cameras.clone(),
    );
    let progress = async {
        arrived(&f.provider, |action, destination| {
            action == plate && destination == target(4)
        })
        .await;
        let other = machine(f.pool(), None).await;
        let mut jobs = Jobs::new(other);
        jobs.observe(f.pool(), &report_bambu(1, 1, 10))
            .await
            .unwrap();
        let crossing = report_bambu(1, 2, 55);
        jobs.observe(f.pool(), &crossing).await.unwrap();
        let delivered = arrived(&f.provider, |action, destination| {
            action != plate && destination == target(1)
        })
        .await;
        // Destination 4 still holds both attempts. The persisted job action
        // must belong to the other printer's crossing, not the plate check.
        let rows = store::next_batch(f.pool(), Some(store::Lane::JobText))
            .await
            .unwrap();
        assert!(
            rows.iter()
                .any(|row| row.job_id == jobs.alert_photo_job(&crossing)
                    && ActionId::from(row.event_id) == delivered)
        );
    };
    tokio::select! {
        () = sending => panic!("outbox worker stopped before dispatch"),
        result = timeout(Duration::from_secs(7), progress) => result.unwrap(),
    }
    assert!(f.provider.attached.lock().unwrap().is_empty());
}

async fn arrived(
    provider: &Provider,
    matching: impl Fn(ActionId, Destination) -> bool,
) -> ActionId {
    loop {
        let action = provider
            .sent
            .lock()
            .unwrap()
            .iter()
            .find_map(|(action, destination, _)| {
                matching(*action, *destination).then_some(*action)
            });
        if let Some(action) = action {
            return action;
        }
        provider.arrived.notified().await;
    }
}
