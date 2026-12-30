use super::*;

const PATH: &str = "/api/slicer/browser-engines";
const OTHER: Uuid = Uuid::from_u128(11);

pub(super) async fn without_jobs(mode: JobMode) -> Fixture {
    workspace_with(
        (mode, Ok(Selection::Sqlite("slicer.sqlite3".into()))),
        async { panic!("must not probe native engines") },
        None,
        |_| (),
        None,
    )
    .await
}

async fn exchange(api: &Router, owner: Uuid, body: Option<Value>, expected: StatusCode) -> Value {
    let request = Request::builder()
        .uri(PATH)
        .header("x-prism3d-profile", owner.to_string())
        .header(
            "x-prism3d-role",
            if owner == OTHER { "admin" } else { "user" },
        );
    let req = match body {
        Some(value) => request
            .method(Method::PUT)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(value.to_string())),
        None => request.body(Body::empty()),
    };
    let response = api.clone().oneshot(req.unwrap()).await.unwrap();
    assert_eq!(response.status(), expected);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let bytes = to_bytes(response.into_body(), 32 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn read(api: &Router, owner: Uuid) -> Value {
    exchange(api, owner, None, StatusCode::OK).await
}

#[tokio::test]
async fn disabled_jobs_leave_personal_choices_available_without_native_tools_or_scratch() {
    for mode in [
        JobMode::Omitted,
        JobMode::Unavailable("home_assistant_isolation"),
    ] {
        let f = without_jobs(mode).await;
        assert!(f.task.is_none());
        let anonymous = Request::get(PATH).body(Body::empty()).unwrap();
        assert_eq!(request(&f.api, anonymous).await.0, StatusCode::UNAUTHORIZED);
        assert!(!f.root.join("slicer.sqlite3").exists());
        let mut choice = read(&f.api, USER).await;
        choice["enabled"] = json!(["future-engine"]);
        let saved = exchange(&f.api, USER, Some(choice), StatusCode::OK).await;
        assert_eq!(read(&f.api, USER).await, saved);
        assert!(!f.root.join("slices").exists());
    }
}

#[tokio::test]
async fn invalid_choices_do_not_overwrite_preferences() {
    let f = without_jobs(JobMode::Omitted).await;
    let first = read(&f.api, USER).await;
    for ids in [
        json!(["one", "one"]),
        json!([""]),
        json!([".missing"]),
        json!(["folder/name"]),
        json!(["a".repeat(129)]),
        json!((0..65).map(|n| n.to_string()).collect::<Vec<_>>()),
    ] {
        let mut draft = first.clone();
        draft["enabled"] = ids;
        let rejected = exchange(&f.api, USER, Some(draft), StatusCode::UNPROCESSABLE_ENTITY).await;
        assert_eq!(rejected["code"], "invalid");
    }
    assert_eq!(read(&f.api, USER).await, first);
}

#[tokio::test]
async fn storage_failures_never_look_like_an_empty_selection_or_fall_back_to_sqlite() {
    for db in [
        Err("shared_database"),
        Ok(Selection::Postgres("postgres://db".into())),
    ] {
        let f = workspace_with(
            (JobMode::Enabled, db),
            std::future::ready(Engines::new()),
            None,
            |_| (),
            None,
        )
        .await;
        let draft = json!({"profile_scope":USER,"enabled":[],"revision":Uuid::nil()});
        for data in [None, Some(draft)] {
            let failure = exchange(&f.api, USER, data, StatusCode::SERVICE_UNAVAILABLE).await;
            assert_eq!(failure["code"], "dependency");
        }
        assert!(!f.root.join("slicer.sqlite3").exists());
    }
}

#[tokio::test]
async fn preferences_retry_on_the_same_router_when_storage_becomes_available() {
    let f = workspace_with(
        (
            JobMode::Omitted,
            Ok(Selection::Sqlite("missing/slicer.sqlite3".into())),
        ),
        async { panic!("jobs disabled") },
        None,
        |_| (),
        None,
    )
    .await;
    let unavailable = exchange(&f.api, USER, None, StatusCode::SERVICE_UNAVAILABLE).await;
    assert_eq!(unavailable["code"], "dependency");
    tokio::fs::create_dir(f.root.join("missing")).await.unwrap();
    let mut draft = read(&f.api, USER).await;
    draft["enabled"] = json!(["vendor.one"]);
    let saved = exchange(&f.api, USER, Some(draft), StatusCode::OK).await;
    assert_eq!(saved["enabled"], json!(["vendor.one"]));
    assert_eq!(read(&f.api, USER).await, saved);
}

#[tokio::test]
async fn preferences_survive_a_restart_and_a_change_in_job_mode() {
    let pg = test_support::postgres().await;
    let db = Selection::Postgres(pg.url.clone());
    let f = workspace_with(
        (JobMode::Omitted, Ok(db.clone())),
        async { panic!("jobs disabled") },
        None,
        |_| (),
        None,
    )
    .await;
    let mut draft = read(&f.api, USER).await;
    draft["enabled"] = json!(["Orca", "maker_2"]);
    let saved = exchange(&f.api, USER, Some(draft), StatusCode::OK).await;
    drop(f);
    let reopened = fixture(db, Engines::new()).await;
    wait_for(&reopened.api, "empty").await;
    assert_eq!(read(&reopened.api, USER).await, saved);
}

#[tokio::test]
async fn devices_share_only_their_own_profile_and_stale_writes_cannot_undo_a_change() {
    let pg = test_support::postgres().await;
    for database in [
        Selection::Sqlite("slicer.sqlite3".into()),
        Selection::Postgres(pg.url.clone()),
    ] {
        let f = fixture(database, Engines::new()).await;
        let first = read(&f.api, USER).await;
        assert_eq!(
            first,
            json!({"profile_scope": USER, "enabled": [], "revision": Uuid::nil()})
        );
        let mut draft = first.clone();
        draft["enabled"] = json!(["vendor.one", "fork-2"]);
        let saved = exchange(&f.api, USER, Some(draft.clone()), StatusCode::OK).await;
        assert_eq!(saved["enabled"], json!(["fork-2", "vendor.one"]));
        assert_ne!(saved["revision"], first["revision"]);
        assert_eq!(read(&f.api, USER).await, saved);
        assert_eq!(read(&f.api, OTHER).await["enabled"], json!([]));
        let mismatch = exchange(
            &f.api,
            OTHER,
            Some(saved.clone()),
            StatusCode::PRECONDITION_FAILED,
        )
        .await;
        assert_eq!(mismatch["code"], "stale_preference");
        assert_eq!(read(&f.api, OTHER).await["enabled"], json!([]));
        let mut clear = saved.clone();
        clear["enabled"] = json!([]);
        let empty = exchange(&f.api, USER, Some(clear), StatusCode::OK).await;
        assert_eq!(empty["enabled"], json!([]));
        for stale in [saved, draft] {
            let conflict =
                exchange(&f.api, USER, Some(stale), StatusCode::PRECONDITION_FAILED).await;
            assert_eq!(conflict["code"], "stale_preference");
        }
        assert_eq!(read(&f.api, USER).await, empty);
    }
}
