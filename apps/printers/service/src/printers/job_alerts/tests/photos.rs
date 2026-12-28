use axum::{Router, http::header, routing::get};
use bytes::Bytes;
use image::{Rgb, RgbImage, codecs::jpeg::JpegEncoder};
use sqlx::types::chrono::Utc;
use tokio::{net::TcpListener, sync::oneshot};

use super::{
    events::{machine, save},
    *,
};
use crate::printers::{Cameras, finish_photo::Candidate, pictures::Image};

pub(super) fn jpeg() -> Vec<u8> {
    let mut result = Vec::new();
    JpegEncoder::new(&mut result)
        .encode_image(&RgbImage::from_pixel(19, 13, Rgb([150, 160, 170])))
        .unwrap();
    result
}

async fn allow(pool: &Pool, targets: &[u128]) {
    let mut policy = store::read(pool).await.unwrap();
    policy.destinations = targets.iter().copied().map(selection).collect();
    policy.photos = vec![selection(1)];
    policy.started = Some("S/{printer}".into());
    policy.finished = Some("C/{printer}".into());
    save(pool, policy).await;
}

struct CameraFixture {
    cameras: Cameras,
    url: String,
    requested: tokio::sync::mpsc::UnboundedReceiver<oneshot::Sender<()>>,
    server: tokio::task::JoinHandle<()>,
}

impl CameraFixture {
    async fn start() -> Self {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let (notify, requested) = tokio::sync::mpsc::unbounded_channel();
        let routes = Router::new().route(
            "/still.jpg",
            get(move || {
                let (proceed, wait) = oneshot::channel();
                notify.send(proceed).unwrap();
                async move {
                    let _ = wait.await;
                    ([(header::CONTENT_TYPE, "image/jpeg")], jpeg())
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(socket, routes).await.unwrap() });
        Self {
            cameras: Cameras::with_fixture(Duration::ZERO, addr),
            url: format!("http://camera.invalid:{}/still.jpg", addr.port()),
            requested,
            server,
        }
    }
}

impl Drop for CameraFixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

#[tokio::test]
async fn opted_in_live_recipients_get_the_native_snapshot_without_delaying_text_fanout() {
    let db = Database::new().await;
    let pool = &db.pool;
    let mut camera = CameraFixture::start().await;
    let printer = machine(pool, Some(&camera.url)).await;
    allow(pool, &[1, 2]).await;
    let mut jobs = Jobs::new(printer);
    let start = report("new-native", "printing");
    let at = Utc::now();
    jobs.observe(pool, &start).await.unwrap();
    let job = jobs.alert_photo_job(&start).unwrap();
    let photos = photo::Photos::default();
    photos.observe(printer, job, at, None);
    let provider = Arc::default();
    let sender = registration(&provider);
    let capture = worker::Capture {
        photos: &photos,
        cameras: &camera.cameras,
    };
    let rows = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let mut sending = std::pin::pin!(worker::dispatch(pool, &sender, &rows, Some(&capture)));
    let reply = tokio::select! {
        reply = camera.requested.recv() => reply.unwrap(),
        result = &mut sending => panic!("did not wait for the fixture image: {result:?}"),
    };
    let text = store::next_batch(pool, Some(store::Lane::JobText))
        .await
        .unwrap();
    assert!(worker::dispatch(pool, &sender, &text, None).await.unwrap());
    let action = rows[0].event_id.into();
    assert_eq!(
        *provider.sent.lock().unwrap(),
        [(action, target(2), "S/Bench".into())]
    );
    reply.send(()).unwrap();
    assert!(sending.await.unwrap());
    let attached = provider.attached.lock().unwrap();
    assert_eq!(attached.len(), 1);
    assert_eq!((attached[0].0, attached[0].1), (action, target(1)));
    let frame = image::load_from_memory(&attached[0].2).unwrap();
    assert_eq!((frame.width(), frame.height()), (19, 13));
}

#[tokio::test]
async fn a_camera_replaced_during_capture_never_attaches_its_frame_or_loses_text() {
    let db = Database::new().await;
    let pool = &db.pool;
    let mut camera = CameraFixture::start().await;
    let printer = machine(pool, Some(&camera.url)).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    let poll = report("one", "printing");
    let at = Utc::now();
    jobs.observe(pool, &poll).await.unwrap();
    let photos = photo::Photos::default();
    photos.observe(printer, jobs.alert_photo_job(&poll).unwrap(), at, None);
    let provider = Arc::default();
    let sender = registration(&provider);
    let capture = worker::Capture {
        photos: &photos,
        cameras: &camera.cameras,
    };
    let rows = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let mut send = std::pin::pin!(worker::dispatch(pool, &sender, &rows, Some(&capture)));
    let request = tokio::select! {
        request = camera.requested.recv() => request.unwrap(),
        result = &mut send => panic!("frame did not reach the capture gate: {result:?}"),
    };
    let rotated = Query::update()
        .table("printers")
        .value("still_revision", Uuid::new_v4())
        .and_where(Expr::col("id").eq(printer))
        .take();
    query_pool!(pool, rotated, query_with, execute).unwrap();
    request.send(()).unwrap();
    assert!(send.await.unwrap());
    assert!(provider.attached.lock().unwrap().is_empty());
    assert_eq!(
        *provider.sent.lock().unwrap(),
        [(rows[0].event_id.into(), target(1), "S/Bench".into())]
    );
}

#[tokio::test]
async fn finish_uses_only_the_run_bound_candidate_never_capturing_after_completion() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    let start = report("one", "printing");
    jobs.observe(pool, &start).await.unwrap();
    let actual_job = jobs.alert_photo_job(&start).unwrap();
    let photos = photo::Photos::default();
    let cameras = Cameras::new(Duration::ZERO);
    let capture = worker::Capture {
        photos: &photos,
        cameras: &cameras,
    };
    let provider = Arc::default();
    let sender = registration(&provider);
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    let done = report("one", "complete");
    let at = Utc::now();
    jobs.observe(pool, &done).await.unwrap();
    let rows = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let revision = rows[0].still_revision.unwrap();
    let mut candidate = Candidate {
        revision,
        image: Image::photo(Bytes::from(jpeg())).unwrap(),
        alert_job: Some(Uuid::new_v4()),
    };
    photos.observe(printer, actual_job, at, Some(&candidate));
    assert_eq!(photos.capture(pool, &cameras, &rows[0]).await, None);
    candidate.alert_job = Some(actual_job);
    photos.observe(printer, actual_job, at, Some(&candidate));
    assert!(
        worker::dispatch(pool, &sender, &rows, Some(&capture))
            .await
            .unwrap()
    );
    assert_eq!(
        *provider.attached.lock().unwrap(),
        [(rows[0].event_id.into(), target(1), jpeg())]
    );
}

#[tokio::test]
async fn restarted_or_unidentified_runs_do_not_turn_pending_intent_into_photo_authority() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    let mut no_identity = report("one", "printing");
    no_identity.job_id = None;
    jobs.observe(pool, &no_identity).await.unwrap();
    assert_eq!(jobs.alert_photo_job(&no_identity), None);
    let provider = Arc::default();
    let sender = registration(&provider);
    let photos = photo::Photos::default();
    let cameras = Cameras::new(Duration::ZERO);
    let capture = worker::Capture {
        photos: &photos,
        cameras: &cameras,
    };
    let pending = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    assert!(
        worker::dispatch(pool, &sender, &pending, Some(&capture))
            .await
            .unwrap()
    );
    assert!(provider.attached.lock().unwrap().is_empty());
    assert_eq!(
        *provider.sent.lock().unwrap(),
        [(pending[0].event_id.into(), target(1), "S/Bench".into())]
    );
    assert!(
        worker::dispatch(pool, &sender, &pending, Some(&capture))
            .await
            .unwrap()
    );
    assert_eq!(provider.sent.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_uncertain_photo_send_reconciles_without_sending_text_after_restart() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    let start = report("one", "printing");
    jobs.observe(pool, &start).await.unwrap();
    let provider = Arc::new(Provider::default());
    let sender = registration(&provider);
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    let done = report("one", "complete");
    let at = Utc::now();
    jobs.observe(pool, &done).await.unwrap();
    let job = jobs.alert_photo_job(&done).unwrap();
    let pending = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let candidate = Candidate {
        revision: pending[0].still_revision.unwrap(),
        image: Image::photo(Bytes::from(jpeg())).unwrap(),
        alert_job: Some(job),
    };
    let photos = photo::Photos::default();
    let cameras = Cameras::new(Duration::ZERO);
    photos.observe(printer, job, at, Some(&candidate));
    let capture = worker::Capture {
        photos: &photos,
        cameras: &cameras,
    };
    provider.lost.store(true, Ordering::SeqCst);
    assert!(
        !worker::dispatch(pool, &sender, &pending, Some(&capture))
            .await
            .unwrap()
    );
    let interrupted = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    assert!(interrupted[0].claimed);
    let restarted = photo::Photos::default();
    let capture = worker::Capture {
        photos: &restarted,
        cameras: &cameras,
    };
    assert!(
        worker::dispatch(pool, &registration(&provider), &interrupted, Some(&capture))
            .await
            .unwrap()
    );
    assert!(store::next(pool).await.unwrap().is_empty());
    let action = pending[0].event_id.into();
    assert_eq!(
        *provider.attached.lock().unwrap(),
        [(action, target(1), jpeg())]
    );
    assert_eq!(
        provider
            .sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, _, _)| *id == action)
            .count(),
        1,
    );
}

#[tokio::test]
async fn a_same_name_replacement_cannot_inherit_the_previous_runs_finish_frame() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    let first = report("first", "printing");
    jobs.observe(pool, &first).await.unwrap();
    let first_id = jobs.alert_photo_job(&first).unwrap();
    let provider = Arc::default();
    let sender = registration(&provider);
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    let done = report("first", "complete");
    let at = Utc::now();
    jobs.observe(pool, &done).await.unwrap();
    let queued = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let candidate = Candidate {
        revision: queued[0].still_revision.unwrap(),
        image: Image::photo(Bytes::from(jpeg())).unwrap(),
        alert_job: Some(first_id),
    };
    let photos = photo::Photos::default();
    photos.observe(printer, first_id, at, Some(&candidate));

    let replacement = report("second", "printing");
    assert_eq!(replacement.job_name, first.job_name);
    jobs.observe(pool, &replacement).await.unwrap();
    let second_id = jobs.alert_photo_job(&replacement).unwrap();
    assert_ne!(first_id, second_id);
    photos.observe(printer, second_id, Utc::now(), None);

    let cameras = Cameras::new(Duration::ZERO);
    let capture = worker::Capture {
        photos: &photos,
        cameras: &cameras,
    };
    assert!(
        worker::dispatch(pool, &sender, &queued, Some(&capture))
            .await
            .unwrap()
    );
    assert!(provider.attached.lock().unwrap().is_empty());
    assert_eq!(
        provider.sent.lock().unwrap()[1],
        (queued[0].event_id.into(), target(1), "C/Bench".into())
    );
}

#[tokio::test]
async fn a_saved_finish_frame_is_not_photo_authority_if_the_owner_cannot_verify_it() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = machine(pool, None).await;
    allow(pool, &[1]).await;
    let mut jobs = Jobs::new(printer);
    jobs.observe(pool, &report("one", "printing"))
        .await
        .unwrap();
    let provider = Arc::default();
    assert!(
        worker::drain_one(pool, &registration(&provider))
            .await
            .unwrap()
    );
    let done = report("one", "complete");
    let at = Utc::now();
    jobs.observe(pool, &done).await.unwrap();
    let job = jobs.alert_photo_job(&done).unwrap();
    let pending = store::next_batch(pool, Some(store::Lane::JobPhoto))
        .await
        .unwrap();
    let candidate = Candidate {
        revision: pending[0].still_revision.unwrap(),
        image: Image::photo(Bytes::from(jpeg())).unwrap(),
        alert_job: Some(job),
    };
    let photos = photo::Photos::default();
    photos.observe(printer, job, at, Some(&candidate));
    assert!(photos.still_current(pool, &pending[0]).await);
    pool.close().await;
    assert!(!photos.still_current(pool, &pending[0]).await);
}
