use super::*;

#[tokio::test]
async fn device_uploads_and_server_saves_cannot_replay_each_other() {
    let pg = test_support::postgres().await;
    for server in [None, Some(&pg)] {
        // Keep identity, project, filename and bytes identical. Only the
        // server result IDs distinguish a slice save from a normal upload.
        let (engine, engines) = tool();
        let f = with_projects(Selection::Sqlite("slicer.sqlite3".into()), engines, server).await;
        wait_for(&f.api, "installed").await;
        let project = create_project(&f.api).await;
        let source = library_source(&f.api, &project).await;
        engine.finish.notify_one();
        assert_eq!(
            request(&f.api, submission(source.clone())).await.0,
            StatusCode::OK
        );
        ready(&f.api, FIRST).await;
        verify_save_ids(&f.api, &project, &source["library"]).await;
    }
}

async fn verify_save_ids(api: &Router, project: &Value, source: &Value) {
    let destination = project["id"].as_str().unwrap();
    let path = format!("/api/projects/library/{destination}/files");
    let upload = |id: Uuid| {
        form(
            &path,
            &[
                ("save_id", id.to_string().as_bytes(), None),
                ("file", b"G1 X1", Some("Spool holder.gcode")),
            ],
        )
    };
    let save = |id: Uuid| {
        json_request(
            &format!("/api/slicer/jobs/{JOB}/{FIRST}/save"),
            json!({"destination":destination,"save_id":id,"name":"Spool holder"}),
        )
    };
    let local = Uuid::new_v4();
    let (status, receipt) = request(api, upload(local)).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(request(api, upload(local)).await, (StatusCode::OK, receipt));
    assert_eq!(request(api, save(local)).await.0, StatusCode::CONFLICT);
    let server = Uuid::new_v4();
    let result = request(api, save(server)).await;
    assert_eq!(result.0, StatusCode::OK);
    assert_eq!(request(api, save(server)).await, result);
    assert_eq!(request(api, upload(server)).await.0, StatusCode::CONFLICT);
    let revision: Uuid = serde_json::from_slice(&result.1).unwrap();
    let path = format!("/api/projects/library/{destination}/revisions/{revision}/server-slice");
    let (status, bytes) = request(api, send(&path).body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let metadata: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(&metadata["source"], source);
    assert_eq!(metadata["plate"], json!(FIRST));
}

#[tokio::test]
async fn a_save_receipt_from_before_recipe_storage_still_replays() {
    let pg = test_support::postgres().await;
    for server in [None, Some(&pg)] {
        let (engine, engines) = tool();
        let f = with_projects(Selection::Sqlite("slicer.sqlite3".into()), engines, server).await;
        let api = &f.api;
        wait_for(api, "installed").await;
        let project = create_project(api).await;
        let source_project = create_project(api).await;
        let source = library_source(api, &source_project).await;
        engine.finish.notify_one();
        assert_eq!(request(api, submission(source)).await.0, StatusCode::OK);
        ready(api, FIRST).await;
        let url = format!("/api/slicer/jobs/{JOB}/{FIRST}/save");
        let intent = json!({"destination":project["id"], "save_id":Uuid::new_v4(),"name":"Slice"});
        let receipt = request(api, json_request(&url, intent.clone())).await;
        assert_eq!(receipt.0, StatusCode::OK);
        let revision: Uuid = serde_json::from_slice(&receipt.1).unwrap();
        simulate_old_receipt(&f, server, revision).await;
        assert_eq!(request(api, json_request(&url, intent)).await, receipt);
        let id = project["id"].as_str().unwrap();
        let path = format!("/api/projects/library/{id}/revisions/{revision}/server-slice");
        let (status, bytes) = request(api, send(&path).body(Body::empty()).unwrap()).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["code"],
            "not_found"
        );
    }
}

async fn simulate_old_receipt(
    f: &Fixture,
    server: Option<&test_support::Postgres>,
    revision: Uuid,
) {
    // Migration 0011 leaves existing saved revisions with a NULL recipe.
    let query = "update project_file_revisions set server_slice=null where id=$1";
    let result = if let Some(server) = server {
        sqlx::query(query)
            .bind(revision)
            .execute(&server.pool)
            .await
            .unwrap()
            .rows_affected()
    } else {
        use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
        let pool = SqlitePool::connect_with(
            SqliteConnectOptions::new().filename(f.root.join("projects.sqlite3")),
        )
        .await
        .unwrap();
        sqlx::query(query)
            .bind(revision)
            .execute(&pool)
            .await
            .unwrap()
            .rows_affected()
    };
    assert_eq!(result, 1);
}

pub(super) async fn check_name_and_replay(api: &Router, project: &Value, url: &str, save_id: Uuid) {
    let destination = project["id"].clone();
    let path = format!(
        "/api/projects/library/{}/files",
        destination.as_str().unwrap()
    );
    let (_, bytes) = request(api, send(&path).body(Body::empty()).unwrap()).await;
    let history: Value = serde_json::from_slice(&bytes).unwrap();
    let files = history["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert!(
        files
            .iter()
            .any(|file| file["file_name"] == "Spool holder · Plate 02.gcode")
    );
    for (name, status) in [
        ("../elsewhere", StatusCode::UNPROCESSABLE_ENTITY),
        ("Already.GCODE", StatusCode::UNPROCESSABLE_ENTITY),
        ("Wrong.3mf", StatusCode::UNPROCESSABLE_ENTITY),
        ("Changed", StatusCode::CONFLICT),
    ] {
        let save = json_request(
            &format!("{url}/save"),
            json!({"destination":destination,"save_id":save_id,"name":name}),
        );
        assert_eq!(request(api, save).await.0, status);
    }
}

#[test]
fn retryable_and_permanent_save_refusals_remain_distinct() {
    use access::refusal;
    use slicer_service::Error;
    assert!(matches!(
        refusal(StatusCode::REQUEST_TIMEOUT),
        Error::SaveTimeout
    ));
    assert!(matches!(
        refusal(StatusCode::TOO_MANY_REQUESTS),
        Error::Busy
    ));
    assert!(matches!(
        refusal(StatusCode::INSUFFICIENT_STORAGE),
        Error::Space
    ));
    assert!(matches!(
        refusal(StatusCode::UNAUTHORIZED),
        Error::Unauthorized
    ));
    assert!(matches!(refusal(StatusCode::FORBIDDEN), Error::Forbidden));
    assert!(matches!(
        refusal(StatusCode::SERVICE_UNAVAILABLE),
        Error::Dependency
    ));
}

#[tokio::test]
async fn library_archive_limits_are_a_permanent_413_not_a_service_outage() {
    let mut engines = Engines::new();
    engines.insert(
        Server::PrusaSlicer,
        Arc::new(Controlled {
            started: Notify::new(),
            finish: Notify::new(),
            format: Format::SlicedThreeMf,
        }),
    );
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await;
    wait_for(&f.api, "installed").await;
    let project = create_project(&f.api).await;
    // The Library applies the same 413 to too many entries and expanded bytes.
    // Exceed the entry limit without allocating a half-GiB fixture.
    let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for n in 0..=project_service::three_mf::Limits::default().entries {
        archive
            .start_file(
                format!("parts/{n}"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
    }
    let content = archive.finish().unwrap().into_inner();
    let digest: [u8; 32] = Sha256::digest(&content).into();
    let description=json!({"request":plan(json!({"device":JOB})),"plates":[{"id":SECOND,"encoding":"three_mf","input_bytes":content.len(),"checksum":digest}]}).to_string();
    let upload = form(
        "/api/slicer/jobs",
        &[
            ("plan", description.as_bytes(), None),
            (&SECOND.to_string(), &content, Some("package.3mf")),
        ],
    );
    assert_eq!(request(&f.api, upload).await.0, StatusCode::OK);
    let intent = json!({
        "destination":{"type":"existing","project_id":project["id"]},
        "name":"Part","save_id":Uuid::new_v4()
    });
    let (status, data) =
        tokio::time::timeout(Duration::from_secs(10), wait_for_save(&f.api, &intent))
            .await
            .unwrap();
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        serde_json::from_slice::<Value>(&data).unwrap()["code"],
        "limit"
    );
}

async fn wait_for_save(api: &Router, intent: &Value) -> (StatusCode, Vec<u8>) {
    loop {
        let response = request(
            api,
            super::device_save::form_for(SECOND, intent, "original.stl", b"device snapshot"),
        )
        .await;
        if response.0 != StatusCode::NOT_FOUND {
            return response;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn only_admins_set_a_shared_preference_and_no_grant_can_print() {
    let pg = test_support::postgres().await;
    let f = fixture(Selection::Postgres(pg.url.clone()), Engines::new()).await;
    wait_for(&f.api, "empty").await;
    assert!(!f.root.join("slicer.sqlite3").exists());
    let printer = plan(json!({"device":JOB}))["printer"].clone();
    let preference = json!({"printer":printer,"server":"orca_slicer"});
    let change = |role: &'static str| {
        let mut req = json_request("/api/slicer/preferred", preference.clone());
        *req.method_mut() = Method::PUT;
        req.headers_mut()
            .insert("x-prism3d-role", role.parse().unwrap());
        req
    };
    assert_eq!(
        request(&f.api, change("user")).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(request(&f.api, change("admin")).await.0, StatusCode::OK);
    let (code, body) = request(&f.api, json_request("/api/slicer/preferred", printer)).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        "orca_slicer"
    );
    assert_eq!(
        request(&f.api, json_request("/api/slicer/print", json!({})))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn unusable_database_is_not_an_empty_registry_and_never_takes_library_down() {
    let selection = Selection::Sqlite("projects.sqlite3".into());
    let f = fixture(selection, Engines::new()).await;
    let response = wait_for_reason(&f.api, "shared_database").await;
    assert_eq!(response["state"], "unavailable");
    create_project(&f.api).await;
    assert!(!f.root.join("slices").exists());
    let invalid = fixture(Selection::Postgres("postgres://db".into()), Engines::new()).await;
    wait_for_reason(&invalid.api, "database_configuration").await;
    let unreachable = fixture(
        Selection::Sqlite("absent/slicer.sqlite3".into()),
        Engines::new(),
    )
    .await;
    wait_for_reason(&unreachable.api, "database").await;
}

#[tokio::test]
async fn a_linked_temporary_directory_makes_only_slicing_unavailable() {
    let selection = Selection::Sqlite("slicer.sqlite3".into());
    let f = prepared(selection, Engines::new(), None, |root| {
        std::fs::create_dir(root.join("other")).unwrap();
        std::os::unix::fs::symlink(root.join("other"), root.join("slices")).unwrap();
    })
    .await;
    wait_for_reason(&f.api, "temporary_storage").await;
    create_project(&f.api).await;
    assert_eq!(std::fs::read_dir(f.root.join("other")).unwrap().count(), 0);
}

async fn wait_for_reason(api: &Router, reason: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (code, bytes) = request(api, send(ROOT).body(Body::empty()).unwrap()).await;
            assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            if result["reason"] == reason {
                return result;
            }
            assert_eq!(result["reason"], "starting");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_linked_directory_is_not_chmodded_or_used_for_slicing() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let target = root.join("other");
    let link = root.join("slices");
    tokio::fs::create_dir(&target).await.unwrap();
    tokio::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o750))
        .await
        .unwrap();
    tokio::fs::symlink(&target, &link).await.unwrap();
    assert_eq!(private_mode(&link), Err(()));
    assert_eq!(
        tokio::fs::metadata(target)
            .await
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o750
    );
}

#[tokio::test]
async fn jobs_by_file_recheck_the_exact_source_and_scope_results_to_the_profile() {
    let (engine, engines) = tool();
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await;
    wait_for(&f.api, "installed").await;
    let source = json!({"device":Uuid::new_v4()});
    engine.finish.notify_one();
    assert_eq!(
        request(&f.api, submission(source.clone())).await.0,
        StatusCode::OK
    );
    ready(&f.api, FIRST).await;
    let lookup = json!({"source":source,"printer":plan(source.clone())["printer"],"server":"prusa_slicer","plates":[]});
    let path = "/api/slicer/jobs/file";
    let (code, bytes) = request(&f.api, json_request(path, lookup.clone())).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()[0]["request"]["id"],
        json!(JOB)
    );
    let mut other = json_request(path, lookup);
    other.headers_mut().insert(
        "x-prism3d-profile",
        Uuid::new_v4().to_string().parse().unwrap(),
    );
    let (_, bytes) = request(&f.api, other).await;
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!([]));
}
