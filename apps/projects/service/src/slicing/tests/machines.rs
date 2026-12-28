use super::*;
use axum::{extract::Path as Route, routing::post};
use tokio::net::UnixListener;

const MACHINE: Uuid = Uuid::from_u128(5);

fn connected() -> Value {
    let mut request = plan(json!({"device":JOB}));
    request["printer"]["connected"] = json!(MACHINE);
    request["printer"]["target"]["model"] = json!("prusa-mk4s");
    request
}

struct Peer {
    directory: tempfile::TempDir,
    path: PathBuf,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl Peer {
    fn new() -> Self {
        // Keep the socket path short even on macOS.
        let directory = tempfile::tempdir_in(".").unwrap();
        let path = PathBuf::from(directory.path().file_name().unwrap());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        Self {
            directory,
            path,
            task: None,
        }
    }

    async fn mount(&self, engines: Engines) -> Fixture {
        let f = workspace(
            Selection::Sqlite("jobs.db".into()),
            engines,
            None,
            |_| (),
            Some(self.path.clone()),
        )
        .await;
        wait_for(&f.api, "installed").await;
        f
    }

    async fn serve(&mut self, status: StatusCode) {
        self.decisions(move || status).await;
    }

    async fn decisions(&mut self, decide: impl Fn() -> StatusCode + Clone + Send + Sync + 'static) {
        if let Some(previous) = self.task.take() {
            previous.abort();
            let _stopped = previous.await;
            std::fs::remove_file(self.directory.path().join("targets.sock")).unwrap();
        }
        let socket = UnixListener::bind(self.path.join("targets.sock")).unwrap();
        let check = move |Route(id): Route<Uuid>,
                          headers: axum::http::HeaderMap,
                          Json(body): Json<Value>| async move {
            assert_eq!(id, MACHINE);
            assert_eq!(body, json!({"maker":"prusa","model":"prusa-mk4s"}));
            assert!(!headers.contains_key(header::COOKIE));
            assert!(!headers.contains_key(header::AUTHORIZATION));
            assert!(!headers.contains_key("x-prism3d-profile"));
            assert!(!headers.contains_key("x-prism3d-role"));
            let status = decide();
            if status == StatusCode::REQUEST_TIMEOUT {
                return std::future::pending().await;
            }
            status
        };
        let routes = Router::new().route("/v1/slice-target/{id}", post(check));
        self.task = Some(tokio::spawn(axum::serve(socket, routes).into_future()));
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

async fn answer(api: &Router, request_body: Request, status: StatusCode) -> Value {
    let (actual, bytes) = request(api, request_body).await;
    assert_eq!(actual, status);
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn connected_preferences_require_a_fresh_decision_and_pass_no_credentials() {
    let mut peer = Peer::new();
    let f = peer.mount(tool().1).await;
    let preferred = || {
        let mut req = json_request("/api/slicer/preferred", connected()["printer"].clone());
        req.headers_mut()
            .insert(header::AUTHORIZATION, "Bearer private".parse().unwrap());
        req
    };
    assert_eq!(
        answer(&f.api, preferred(), StatusCode::SERVICE_UNAVAILABLE).await["code"],
        "dependency"
    );
    peer.serve(StatusCode::NO_CONTENT).await;
    assert_eq!(
        answer(&f.api, preferred(), StatusCode::OK).await,
        "prusa_slicer"
    );
    for (reply, expected, code) in [
        (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND, "not_found"),
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid",
        ),
        (
            StatusCode::OK,
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency",
        ),
        (
            StatusCode::TEMPORARY_REDIRECT,
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency",
        ),
        (
            StatusCode::REQUEST_TIMEOUT,
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency",
        ),
    ] {
        peer.serve(reply).await;
        assert_eq!(answer(&f.api, preferred(), expected).await["code"], code);
    }
    peer.serve(StatusCode::NO_CONTENT).await;
    assert_eq!(
        answer(&f.api, preferred(), StatusCode::OK).await,
        "prusa_slicer"
    );
}

#[tokio::test]
async fn an_exposed_socket_cannot_authorize_a_target_or_disable_model_only_slicing() {
    let mut peer = Peer::new();
    let f = peer.mount(tool().1).await;
    peer.serve(StatusCode::NO_CONTENT).await;
    let availability = |request| json_request("/api/slicer/availability", request);
    std::fs::set_permissions(&peer.path, std::fs::Permissions::from_mode(0o750)).unwrap();
    let refused = answer(
        &f.api,
        availability(connected()),
        StatusCode::SERVICE_UNAVAILABLE,
    )
    .await;
    assert_eq!(refused["code"], "dependency");
    let model = plan(json!({"device":JOB}));
    let accepted = answer(&f.api, availability(model), StatusCode::OK).await;
    assert_eq!(
        accepted["availability"],
        json!({"available":{"version":"1"}})
    );
    std::fs::set_permissions(&peer.path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let checked = answer(&f.api, availability(connected()), StatusCode::OK).await;
    assert_eq!(checked, accepted);
}

#[tokio::test]
async fn loss_of_visibility_during_upload_cannot_publish_a_job() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let mut peer = Peer::new();
    let f = peer.mount(tool().1).await;
    let visible = Arc::new(AtomicBool::new(true));
    peer.decisions(move || {
        if visible.swap(false, Ordering::SeqCst) {
            StatusCode::NO_CONTENT
        } else {
            StatusCode::NOT_FOUND
        }
    })
    .await;
    assert_eq!(
        answer(&f.api, submit(connected()), StatusCode::NOT_FOUND).await["code"],
        "not_found"
    );
    let lookup = json_request(
        "/api/slicer/jobs/file",
        json!({
            "source":{"device":JOB},"printer":connected()["printer"],"server":"prusa_slicer","plates":[]
        }),
    );
    assert_eq!(answer(&f.api, lookup, StatusCode::OK).await, json!([]));
    peer.serve(StatusCode::NO_CONTENT).await;
    let job = answer(&f.api, submit(connected()), StatusCode::OK).await;
    assert_eq!(job["request"]["id"], json!(JOB));
}

#[tokio::test]
async fn retry_rechecks_the_connected_target_but_cancelling_and_reading_need_no_machine() {
    let mut peer = Peer::new();
    let (engine, engines) = tool();
    let f = peer.mount(engines).await;
    let api = &f.api;
    peer.serve(StatusCode::NOT_FOUND).await;
    assert_eq!(
        answer(api, submit(connected()), StatusCode::NOT_FOUND).await["code"],
        "not_found"
    );
    peer.serve(StatusCode::NO_CONTENT).await;
    let submitted = answer(api, submit(connected()), StatusCode::OK).await;
    tokio::time::timeout(Duration::from_secs(10), engine.started.notified())
        .await
        .unwrap();
    let command = |action| {
        json_request(
            &format!("/api/slicer/jobs/{JOB}"),
            json!({"attempt":submitted["attempt"],"change":action}),
        )
    };
    peer.serve(StatusCode::NOT_FOUND).await;
    assert_eq!(
        answer(api, command("cancel"), StatusCode::OK).await["phase"],
        "cancelled"
    );
    assert_eq!(
        answer(api, command("retry"), StatusCode::NOT_FOUND).await["code"],
        "not_found"
    );
    peer.serve(StatusCode::SERVICE_UNAVAILABLE).await;
    let mut stranger = command("retry");
    stranger
        .headers_mut()
        .insert("x-prism3d-profile", SECOND.to_string().parse().unwrap());
    stranger
        .headers_mut()
        .insert("x-prism3d-role", "admin".parse().unwrap());
    assert_eq!(
        answer(api, stranger, StatusCode::NOT_FOUND).await["code"],
        "not_found"
    );
    assert_eq!(
        answer(api, command("retry"), StatusCode::SERVICE_UNAVAILABLE).await["code"],
        "dependency"
    );
    peer.serve(StatusCode::NO_CONTENT).await;
    let retried = answer(api, command("retry"), StatusCode::OK).await;
    assert_ne!(retried["attempt"], submitted["attempt"]);
    assert_eq!(retried["request"]["printer"], connected()["printer"]);
    peer.serve(StatusCode::SERVICE_UNAVAILABLE).await;
    engine.finish.notify_one();
    ready(api, FIRST).await;
}
