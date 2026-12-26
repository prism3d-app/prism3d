use super::*;

async fn installation(
    disk: &tempfile::TempDir,
    active: Arc<AtomicBool>,
) -> filament_service::HomeAssistant {
    let root = disk.path().canonicalize().unwrap();
    let lookup = |name: &str| match name {
        "FILAMENT_MODE" => Some("home-assistant".into()),
        "PRISM3D_PUBLIC_URL" => Some("https://labels.example".into()),
        "FILAMENT_BIND" | "FILAMENT_INTEGRATION_BIND" => Some("127.0.0.1:0".into()),
        "FILAMENT_CATALOG" => Some(test_support::catalog().display().to_string()),
        "PRISM3D_HOST_SQLITE_PATH" => Some(root.join("host.db").display().to_string()),
        "PRISM3D_FILAMENT_SQLITE_PATH" => Some(root.join("inventory.db").display().to_string()),
        _ => None,
    };
    let settings = Settings::from_lookup(lookup).unwrap();
    let verifier = supervisor(active, Sensors::default()).await;
    start_home_assistant(&settings, verifier, lookup)
        .await
        .unwrap()
}

#[tokio::test]
async fn storage_catalog_failure_keeps_ingress_inventory_and_admin_checks_live() {
    let disk = tempfile::tempdir().unwrap();
    let storage = disk.path().join("prism3d-storage");
    tokio::fs::DirBuilder::new()
        .mode(0o700)
        .create(&storage)
        .await
        .unwrap();
    let catalog = storage.join("catalog.sqlite3");
    tokio::fs::write(&catalog, b"not a database").await.unwrap();
    let app = installation(&disk, Arc::new(AtomicBool::new(true))).await;
    let (human, task) = listen_owned(from_supervisor(app.ingress.1)).await;
    let url = format!("{human}/api/storage/admin");
    let member = browser(MEMBER);
    expect(member.get(format!("{human}/api/filament/spools")), 200).await;
    expect(member.get(&url), 403).await;
    expect(member.put(&url), 403).await;
    let admin = browser(ADMIN);
    let edit = json!({"action":"add_filesystem","name":"Vault","root":"archive"});
    for request in [admin.get(&url), admin.put(&url).json(&edit)] {
        assert_eq!(
            body(request, 503).await,
            json!({"code":"storage_unavailable"})
        );
    }
    stop(task).await;
    assert_eq!(tokio::fs::read(catalog).await.unwrap(), b"not a database");
    assert!(!storage.join("local").exists());
}

#[tokio::test]
async fn storage_requires_current_supervisor_administration_on_the_human_listener() {
    let disk = tempfile::tempdir().unwrap();
    let active = Arc::new(AtomicBool::new(true));
    let app = installation(&disk, active.clone()).await;
    let (human, human_task) = listen_owned(from_supervisor(app.ingress.1.clone())).await;
    let (direct, direct_task) = listen_owned(app.ingress.1).await;
    let (machines, machines_task) = listen_owned(app.integrations.unwrap().1).await;
    let url = format!("{human}/api/storage/admin");
    let admin = browser(ADMIN);
    let member = browser(MEMBER);
    expect(admin.get(format!("{machines}/api/storage/admin")), 404).await;
    expect(admin.get(format!("{direct}/api/storage/admin")), 403).await;
    expect(member.get(&url), 403).await;
    expect(member.put(&url), 403).await;
    let view = expect(admin.get(&url), 200).await;
    assert_eq!(view.headers()[header::CACHE_CONTROL], "private, no-store");
    let overview: Value = view.json().await.unwrap();
    let local = &overview["locations"][0];
    assert_eq!(local["health"], "available");
    let edit = json!({
        "action": "quota", "id": local["id"], "revision": local["revision"], "bytes": "4096"
    });
    let stale = admin
        .put(&url)
        .json(&edit)
        .header("x-filament-if-profile", MEMBER);
    let denied = expect(stale, 401).await;
    assert_eq!(denied.headers()["x-filament-access"], "denied");
    expect(admin.put(&url).json(&edit), 204).await;
    assert_eq!(
        body(admin.put(&url).json(&edit), 409).await["code"],
        "storage_conflict"
    );
    active.store(false, Ordering::SeqCst);
    let denied = expect(admin.get(&url), 403).await;
    assert_eq!(denied.headers()["x-filament-access"], "denied");
    expect(admin.put(&url).json(&edit), 403).await;
    active.store(true, Ordering::SeqCst);
    let current = body(admin.get(&url), 200).await;
    assert_eq!(
        current["locations"][0]["capacity"]["admin_quota_bytes"],
        "4096"
    );
    tokio::join!(stop(human_task), stop(direct_task), stop(machines_task));
}

#[tokio::test]
async fn storage_rechecks_core_after_admission_before_saving_a_slow_edit() {
    use axum::{body::Body, extract::Request, middleware::map_request};
    use futures_util::StreamExt;

    let disk = tempfile::tempdir().unwrap();
    let active = Arc::new(AtomicBool::new(true));
    let app = installation(&disk, active.clone()).await;
    // The gate checks the account before the handler starts consuming JSON.
    // Disable it exactly as the body arrives, without racing a clock.
    let account = active.clone();
    let revoke = map_request(move |request: Request| {
        let account = account.clone();
        std::future::ready(request.map(|body| {
            let stream = body.into_data_stream();
            Body::from_stream(stream.inspect(move |_| account.store(false, Ordering::SeqCst)))
        }))
    });
    let (human, task) = listen_owned(from_supervisor(app.ingress.1.layer(revoke))).await;
    let url = format!("{human}/api/storage/admin");
    let admin = browser(ADMIN);
    let before = body(admin.get(&url), 200).await;
    let local = &before["locations"][0];
    let edit = json!({
        "action":"quota", "id":local["id"], "revision":local["revision"], "bytes":"8192"
    });
    let refused = expect(admin.put(&url).json(&edit), 403).await;
    assert_eq!(refused.headers()["x-filament-access"], "denied");
    active.store(true, Ordering::SeqCst);
    let after = body(admin.get(&url), 200).await;
    assert_eq!(after["locations"][0]["revision"], local["revision"]);
    assert_eq!(
        after["locations"][0]["capacity"]["admin_quota_bytes"],
        Value::Null
    );
    stop(task).await;
}
