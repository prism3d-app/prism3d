use super::super::release_storage::{Catalog, configured};
use super::*;
use axum::body::{Body, to_bytes};
use axum::http::header;
use prism3d_contracts::slicer_v2::{
    Availability, Engine, Estimates, Format, Invocation, Output, Plate, Read, Report, Settings,
    Stream, Summary, Target,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use slicer_service::{Database as Selection, VerifiedInput};
use std::os::unix::fs::PermissionsExt;
use tokio::sync::Notify;

mod batch_save;
mod device_save;
mod machines;
#[cfg(target_os = "linux")]
mod orca;
mod preferences;
mod proxy;
mod release;
mod saved_slice;

const USER: Uuid = Uuid::from_u128(1);
const JOB: Uuid = Uuid::from_u128(2);
const FIRST: Uuid = Uuid::from_u128(3);
const SECOND: Uuid = Uuid::from_u128(4);
const PROFILES: &str = "/api/slicer/profiles";

struct Controlled {
    started: Notify,
    finish: Notify,
    format: Format,
}

impl Engine<VerifiedInput> for Controlled {
    fn availability(&self, _: &Target, _: &Settings) -> Availability {
        Availability::Available {
            version: "1".into(),
        }
    }

    fn slice<'a>(&'a self, plate: Plate<VerifiedInput>, _: Report<'a>) -> Invocation<'a> {
        Box::pin(async move {
            if plate.id.0 == FIRST {
                self.started.notify_one();
                self.finish.notified().await;
            }
            Ok(Output {
                size: plate.input_bytes,
                stream: Box::new(Echo(plate.input)),
                summary: Summary {
                    format: self.format,
                    estimates: Estimates::default(),
                    messages: Vec::new(),
                },
            })
        })
    }
}
struct Echo(VerifiedInput);
impl Stream for Echo {
    fn read<'a>(&'a mut self, data: &'a mut [u8]) -> Read<'a> {
        self.0.read(data)
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    _lock: std::fs::File,
    api: Router,
    task: Option<JoinHandle<()>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

async fn fixture(selection: Selection, engines: Engines) -> Fixture {
    with_projects(selection, engines, None).await
}

async fn with_projects(
    selection: Selection,
    engines: Engines,
    postgres: Option<&test_support::Postgres>,
) -> Fixture {
    prepared(selection, engines, postgres, |_| ()).await
}

async fn prepared(
    selection: Selection,
    engines: Engines,
    postgres: Option<&test_support::Postgres>,
    prepare: impl FnOnce(&Path),
) -> Fixture {
    workspace(selection, engines, postgres, prepare, None).await
}

async fn workspace(
    selection: Selection,
    engines: Engines,
    postgres: Option<&test_support::Postgres>,
    prepare: impl FnOnce(&Path),
    machines: Option<PathBuf>,
) -> Fixture {
    workspace_with(
        (JobMode::Enabled, Ok(selection)),
        std::future::ready(engines),
        postgres,
        prepare,
        machines,
    )
    .await
}

async fn workspace_with(
    (mode, selection): (JobMode, Result<Selection, &'static str>),
    engines: impl Future<Output = Engines> + Send + 'static,
    postgres: Option<&test_support::Postgres>,
    prepare: impl FnOnce(&Path),
    machines: Option<PathBuf>,
) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::create_dir(root.join("library")).unwrap();
    prepare(&root);
    let (config, lock, mut setup) = configured(&root, Catalog::Sqlite, None, |_| None)
        .await
        .unwrap();
    setup.machines = machines;
    setup.mode = mode;
    setup.database = selection.map(|db| match db {
        Selection::Sqlite(path) => Selection::Sqlite(root.join(path)),
        other => other,
    });
    let db = match postgres {
        Some(server) => project_service::Database::Postgres(server.url.clone()),
        None => project_service::Database::Sqlite(root.join("projects.sqlite3")),
    };
    let (_, router, staging) =
        project_service::start_database(&db, "127.0.0.1:0".parse().unwrap(), config)
            .await
            .unwrap();
    let (api, task) = if matches!(setup.mode, JobMode::Omitted) {
        setup.mount_release(router, staging.slices())
    } else {
        setup.mount(router, staging.slices(), engines)
    };
    Fixture {
        _dir: dir,
        root,
        _lock: lock,
        api,
        task,
    }
}

fn send(path: &str) -> axum::http::request::Builder {
    Request::builder()
        .uri(path)
        .header("x-prism3d-profile", USER.to_string())
        .header("x-prism3d-role", "user")
}

async fn request(api: &Router, req: Request) -> (StatusCode, Vec<u8>) {
    let response = api.clone().oneshot(req).await.unwrap();
    (
        response.status(),
        to_bytes(response.into_body(), 100_000)
            .await
            .unwrap()
            .to_vec(),
    )
}

async fn wait_for(api: &Router, state: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let (_, bytes) = request(api, send(ROOT).body(Body::empty()).unwrap()).await;
            let reply: Value = serde_json::from_slice(&bytes).unwrap();
            if reply["state"] == state {
                return reply;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

fn form(path: &str, items: &[(&str, &[u8], Option<&str>)]) -> Request {
    let mut body = Vec::new();
    for (name, data, filename) in items {
        let filename = filename
            .map(|name| format!("; filename=\"{name}\""))
            .unwrap_or_default();
        body.extend_from_slice(
            format!(
                "--boundary\r\nContent-Disposition: form-data; name=\"{name}\"{filename}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(b"--boundary--\r\n");
    send(path)
        .method("POST")
        .header("x-prism3d-upload", "1")
        .header(
            header::CONTENT_TYPE,
            "multipart/form-data; boundary=boundary",
        )
        .body(Body::from(body))
        .unwrap()
}

fn plan(source: Value) -> Value {
    json!({"id":JOB,"printer":{"target":{"maker":"prusa","model":"Example","nozzle_microns":400}},
    "settings":{"slicer":"prusa_slicer","profiles":{"printer":"Example","process":"Fine","filaments":["PLA"],"overrides":{}}},"source":source})
}

fn submission(source: Value) -> Request {
    submit(plan(source))
}

fn submit(request: Value) -> Request {
    let content = "G1 X1";
    let digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();
    let plates = [FIRST, SECOND]
        .map(|id| json!({"id":id,"encoding":"stl","input_bytes":content.len(),"checksum":digest}));
    let description = json!({"request":request,"plates":plates}).to_string();
    form(
        "/api/slicer/jobs",
        &[
            ("plan", description.as_bytes(), None),
            (&FIRST.to_string(), content.as_bytes(), Some("a.stl")),
            (&SECOND.to_string(), content.as_bytes(), Some("b.stl")),
        ],
    )
}

async fn create_project(api: &Router) -> Value {
    let req = form(
        "/api/projects/library",
        &[
            ("import_id", Uuid::new_v4().to_string().as_bytes(), None),
            ("title", b"Sample", None),
            ("source_url", b"https://example.org/design", None),
            (
                "file",
                include_bytes!("../../../../../e2e/fixtures/inbox/hook.3mf"),
                Some("part.3mf"),
            ),
        ],
    );
    let (status, bytes) = request(api, req).await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    serde_json::from_slice(&bytes).unwrap()
}

async fn library_source(api: &Router, project: &Value) -> Value {
    let path = format!(
        "/api/projects/library/{}/files",
        project["id"].as_str().unwrap()
    );
    let (status, bytes) = request(api, send(&path).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let history: Value = serde_json::from_slice(&bytes).unwrap();
    json!({"library": {
        "project": project["id"],
        "file": history["files"][0]["id"],
        "revision": project["revision_id"],
    }})
}

fn tool() -> (Arc<Controlled>, Engines) {
    let engine = Arc::new(Controlled {
        started: Notify::new(),
        finish: Notify::new(),
        format: Format::Gcode,
    });
    let mut engines = Engines::new();
    engines.insert(Server::PrusaSlicer, engine.clone());
    (engine, engines)
}

fn json_request(path: &str, value: Value) -> Request {
    send(path)
        .method("POST")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(value.to_string()))
        .unwrap()
}

#[tokio::test]
async fn exact_revision_and_profile_limit_download_and_explicit_save() {
    let (engine, engines) = tool();
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await;
    let api = &f.api;
    wait_for(api, "installed").await;
    let project = create_project(api).await;
    let source = library_source(api, &project).await;
    let mut stale = source.clone();
    stale["library"]["file"] = json!(Uuid::new_v4());
    assert_eq!(
        request(api, submission(stale)).await.0,
        StatusCode::NOT_FOUND
    );
    let mut connected = plan(source.clone());
    connected["printer"]["connected"] = json!(Uuid::new_v4());
    let (code, body) = request(api, json_request("/api/slicer/availability", connected)).await;
    assert_eq!(
        code,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        String::from_utf8_lossy(&body)
    );
    engine.finish.notify_one();
    assert_eq!(request(api, submission(source)).await.0, StatusCode::OK);
    ready(api, FIRST).await;
    let url = format!("/api/slicer/jobs/{JOB}/{FIRST}");
    let mut private = send(&format!("{url}/download"))
        .body(Body::empty())
        .unwrap();
    private.headers_mut().insert(
        "x-prism3d-profile",
        Uuid::new_v4().to_string().parse().unwrap(),
    );
    assert_eq!(request(api, private).await.0, StatusCode::NOT_FOUND);
    check_save(api, &project, &url).await;
}

async fn check_save(api: &Router, project: &Value, url: &str) {
    let id = Uuid::new_v4();
    let name = "Spool holder · Plate 02";
    let save = |destination: Value| {
        json_request(
            &format!("{url}/save"),
            json!({"save_id":id,"destination":destination,"name":name}),
        )
    };
    assert_eq!(
        request(api, save(json!(Uuid::new_v4()))).await.0,
        StatusCode::NOT_FOUND
    );
    let (status, bytes) = request(api, save(project["id"].clone())).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    let revision: Uuid = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(request(api, save(project["id"].clone())).await.1, bytes);
    release::check_name_and_replay(api, project, url, id).await;
    ready(api, SECOND).await;
    let changed = json_request(
        &format!("/api/slicer/jobs/{JOB}/{SECOND}/save"),
        json!({"destination":project["id"],"save_id":id,"name":name}),
    );
    assert_eq!(request(api, changed).await.0, StatusCode::CONFLICT);
    let path = format!(
        "/api/projects/library/{}/revisions/{revision}/original",
        project["id"].as_str().unwrap()
    );
    let saved = request(api, send(&path).body(Body::empty()).unwrap()).await;
    assert_eq!(saved.1, b"G1 X1");
}

async fn ready(api: &Router, plate: Uuid) {
    ready_with(api, plate, b"G1 X1").await;
}

async fn ready_with(api: &Router, plate: Uuid, expected: &[u8]) {
    let path = format!("/api/slicer/jobs/{JOB}/{plate}/download");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (code, data) = request(api, send(&path).body(Body::empty()).unwrap()).await;
            if code == StatusCode::OK {
                assert_eq!(data, expected);
                break;
            }
            assert_eq!(
                code,
                StatusCode::NOT_FOUND,
                "{}",
                String::from_utf8_lossy(&data)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn storage_outage_recovers_the_queue_without_stopping_library() {
    let (engine, engines) = tool();
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await;
    let api = &f.api;
    wait_for(api, "installed").await;
    let submitted = request(api, submission(json!({"device":Uuid::new_v4()}))).await;
    assert_eq!(
        submitted.0,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&submitted.1)
    );
    tokio::time::timeout(Duration::from_secs(10), engine.started.notified())
        .await
        .unwrap();
    let marker = f.root.join("slices/.prism3d-storage");
    let offline = f.root.join("offline");
    tokio::fs::rename(&marker, &offline).await.unwrap();
    engine.finish.notify_one();
    let down = wait_for(api, "unavailable").await;
    assert_eq!(down["reason"], "temporary_storage");
    create_project(api).await;
    let shared = std::fs::Permissions::from_mode(0o770);
    tokio::fs::set_permissions(f.root.join("slices"), shared)
        .await
        .unwrap();
    tokio::fs::rename(offline, marker).await.unwrap();
    wait_for(api, "installed").await;
    ready(api, SECOND).await;
    let mode = tokio::fs::metadata(f.root.join("slices"))
        .await
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o700);
}

#[tokio::test]
async fn library_works_when_slicer_is_omitted_or_the_package_cannot_isolate() {
    let omitted = preferences::without_jobs(JobMode::Omitted).await;
    assert_eq!(
        request(&omitted.api, send(ROOT).body(Body::empty()).unwrap())
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    create_project(&omitted.api).await;
    let ha = preferences::without_jobs(JobMode::Unavailable("home_assistant_isolation")).await;
    assert_eq!(
        wait_for(&ha.api, "unavailable").await["reason"],
        "home_assistant_isolation"
    );
    create_project(&ha.api).await;
    assert!(!ha.root.join("slices").exists());
}

#[tokio::test]
async fn library_does_not_wait_for_the_engine_probe() {
    let (finish, probe) = tokio::sync::oneshot::channel();
    let f = workspace_with(
        (
            JobMode::Enabled,
            Ok(Selection::Sqlite("slicer.sqlite3".into())),
        ),
        async move { probe.await.unwrap() },
        None,
        |_| (),
        None,
    )
    .await;
    let (status, body) = request(&f.api, send(ROOT).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"state":"unavailable","reason":"starting"})
    );
    let (status, body) = request(&f.api, send(PROFILES).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"state":"unavailable","reason":"starting"})
    );
    create_project(&f.api).await;

    let (_, engines) = tool();
    finish.send(engines).ok().expect("probe is still running");
    assert_eq!(
        wait_for(&f.api, "installed").await["installed"],
        json!(["prusa_slicer"])
    );
    // Registration alone does not make an adapter's settings an editor offer.
    let (status, body) = request(&f.api, send(PROFILES).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!([]));
}

#[tokio::test]
async fn empty_registry_never_bypasses_profile_admission_or_claims_to_be_a_failed_worker() {
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), Engines::new()).await;
    assert_eq!(wait_for(&f.api, "empty").await["installed"], json!([]));
    for req in [
        Request::get(ROOT),
        send(ROOT).header("x-prism3d-profile", USER.to_string()),
        send(ROOT).header("x-prism3d-role", "admin"),
        Request::get(ROOT).header("x-prism3d-profile", USER.to_string()),
        Request::get(ROOT)
            .header("x-prism3d-profile", USER.to_string())
            .header("x-prism3d-role", "member"),
        Request::get(ROOT)
            .header("x-prism3d-profile", USER.to_string())
            .header("x-prism3d-role", "guest"),
    ] {
        assert_eq!(
            request(&f.api, req.body(Body::empty()).unwrap()).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    let (status, bytes) = request(&f.api, submission(json!({"device":Uuid::new_v4()}))).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["reason"],
        "not_installed"
    );
}

#[tokio::test]
async fn a_ready_slicer_with_no_engines_offers_an_empty_profile_list_only_after_sign_in() {
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), Engines::new()).await;
    wait_for(&f.api, "empty").await;
    let (status, bytes) = request(&f.api, send(PROFILES).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!([]));

    let anonymous = Request::get(PROFILES).body(Body::empty()).unwrap();
    let (status, bytes) = request(&f.api, anonymous).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["code"],
        "sign_in_required"
    );
}

#[test]
fn omitted_and_unavailable_are_different_from_an_empty_registry() {
    assert!(matches!(JobMode::select(None), JobMode::Omitted));
    assert!(matches!(
        JobMode::select(Some("disabled".as_ref())),
        JobMode::Omitted
    ));
    assert!(matches!(
        JobMode::select(Some("enabled".as_ref())),
        JobMode::Enabled
    ));
    assert!(matches!(
        JobMode::select(Some("home_assistant".as_ref())),
        JobMode::Unavailable("home_assistant_isolation")
    ));
    assert!(matches!(
        JobMode::select(Some("unknown".as_ref())),
        JobMode::Unavailable("configuration")
    ));
}

#[test]
fn the_slicer_database_is_selected_independently_of_job_mode() {
    let root = Path::new("/workspace");
    let select = |url: Option<&str>| {
        database(
            root,
            url.map(AsRef::as_ref),
            [
                Some("postgres://a@db/projects".into()),
                Some("postgres://b@db/storage".into()),
            ],
        )
    };
    assert!(
        matches!(select(None),Ok(Selection::Sqlite(path)) if path==root.join("slicer.sqlite3"))
    );
    assert!(matches!(select(Some("")), Err("database_configuration")));
    let unreadable = std::os::unix::ffi::OsStrExt::from_bytes(b"postgres://db/\xff");
    assert!(matches!(
        database(root, Some(unreadable), [None, None]),
        Err("database_configuration")
    ));
    for url in [
        "postgres://user@db/projects",
        "postgres://user@db:5432/storage",
    ] {
        assert!(matches!(select(Some(url)), Err("shared_database")));
    }
    assert!(matches!(
        select(Some("postgres://user@db/slicer")),
        Ok(Selection::Postgres(_))
    ));
}
