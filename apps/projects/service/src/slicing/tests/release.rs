use super::*;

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
        request(&f.api, change("member")).await.0,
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
