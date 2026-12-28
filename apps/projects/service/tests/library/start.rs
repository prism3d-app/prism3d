use super::revisions::uuid;
use super::*;

const MUTATION: &str = "X-Prism3D-Mutation";
const SCOPE: &str = "X-Prism3D-Import-Scope";
const IDEA: &str = "Corner shelf";

pub(super) fn idea(location: Uuid) -> Value {
    json!({
        "start_id": Uuid::new_v4(), "location_id": location, "title": "  Corner shelf  ",
        "source_url": format!("  {SOURCE} "), "creator": "  Idea Maker  ", "license": "  CC BY  ",
    })
}

fn request(api: &Api, profile: Uuid, idea: &Value) -> reqwest::RequestBuilder {
    api.client
        .post(format!("{}/start", api.endpoint))
        .header("X-Prism3D-Profile", profile.to_string())
        .header("X-Prism3D-Role", "user")
        .json(idea)
}

pub(super) async fn start(api: &Api, profile: Uuid, idea: &Value, status: u16) -> Value {
    let response = request(api, profile, idea)
        .header(MUTATION, "1")
        .header(SCOPE, profile.to_string())
        .send()
        .await
        .unwrap();
    response_json(response, status).await
}

async fn get(api: &Api, profile: Uuid, path: &str) -> Value {
    response_json(api.get(path, Some(profile)).await, 200).await
}

fn assert_summary(project: &Value, count: u64) {
    assert_eq!(project["title"], IDEA);
    assert_eq!(project["source_url"], SOURCE);
    assert_eq!(project["creator"], "Idea Maker");
    assert_eq!(project["license"], "CC BY");
    assert_eq!(project["file_count"], count);
    for field in ["file_name", "kind", "revision_id"] {
        assert_eq!(project.get(field), Some(&Value::Null), "{field}");
    }
    assert_eq!(project.get("file_id"), None);
}

#[tokio::test]
async fn a_shared_starter_has_no_initial_file_or_storage_publication() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let elsewhere = Uuid::new_v4();
    let location = local::location(&api, writer).await;
    let receipt = start(&api, writer, &idea(location), 201).await;
    let id = uuid(&receipt["project_id"]);
    assert_eq!(receipt, json!({"project_id": id}));
    let path = format!("/{id}");
    let project = get(&api, elsewhere, &path).await;
    assert_summary(&project, 0);
    assert_eq!(project["id"], id.to_string());
    assert_eq!(project["location_id"], location.to_string());
    assert_eq!(get(&api, elsewhere, "").await["projects"], json!([project]));
    assert_eq!(
        get(&api, elsewhere, "?extension=step").await["projects"],
        json!([])
    );
    let files = get(&api, elsewhere, &format!("{path}/files")).await;
    assert_eq!(files["files"], json!([]));
    assert_eq!(files["models"], json!([]));
    assert_eq!(files["generation"], 1);
    let directory = get(&api, elsewhere, &format!("{path}/working-directory")).await;
    assert_eq!(directory["published"], false);
    assert_eq!(directory["ready"], false);
    let objects = storage
        .s3
        .list_objects_v2()
        .bucket(&storage.bucket)
        .send()
        .await
        .unwrap();
    assert_eq!(objects.contents().len(), 0);
}

#[tokio::test]
async fn a_url_only_start_derives_its_title_without_contacting_the_source() {
    let listing = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/listing", listing.local_addr().unwrap());
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let mut idea = idea(local::location(&api, writer).await);
    idea["title"] = json!("  ");
    idea["source_url"] = json!(format!(" {url}  "));
    let receipt = tokio::select! {
        connection = listing.accept() => panic!("contacted the source: {:?}", connection.unwrap().1),
        receipt = start(&api, writer, &idea, 201) => receipt,
    };
    let id = uuid(&receipt["project_id"]);
    let project = get(&api, writer, &format!("/{id}")).await;
    assert_eq!(project["title"], "127.0.0.1");
    assert_eq!(project["source_url"], url);
    idea["title"] = json!("127.0.0.1");
    assert_eq!(start(&api, writer, &idea, 200).await, receipt);
}

#[tokio::test]
async fn invalid_starter_details_do_not_consume_the_start_id() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let mut idea = idea(local::location(&api, writer).await);
    for (field, invalid) in [
        (
            "source_url",
            json!("https://maker:placeholder@example.test/listing"),
        ),
        ("source_url", json!("https://@example.test/")),
        ("source_url", json!("file:///listing")),
        ("source_url", json!("https:///example.test/")),
        (
            "source_url",
            json!(format!("https://example.test/{}", "x".repeat(4096))),
        ),
        ("creator", json!("é".repeat(2049))),
        ("license", json!("a\0b")),
        ("title", json!("a".repeat(161))),
    ] {
        let mut invalid_idea = idea.clone();
        invalid_idea[field] = invalid;
        start(&api, writer, &invalid_idea, 422).await;
    }
    idea["title"] = Value::Null;
    idea["source_url"] = json!(" ");
    start(&api, writer, &idea, 422).await;
    assert_eq!(get(&api, writer, "").await["projects"], json!([]));
    idea["title"] = json!("  Recovered idea  ");
    idea["creator"] = json!(" ");
    idea["license"] = Value::Null;
    let id = uuid(&start(&api, writer, &idea, 201).await["project_id"]);
    let project = get(&api, writer, &format!("/{id}")).await;
    assert_eq!(project["title"], "Recovered idea");
    for field in ["source_url", "creator", "license"] {
        assert_eq!(project.get(field), Some(&Value::Null));
    }
}

#[tokio::test]
async fn a_start_does_not_accept_unbounded_or_non_contract_json() {
    let api = Api::start(Config::default()).await;
    let writer = Uuid::new_v4();
    let mut invalid = idea(Uuid::new_v4());
    invalid["file_name"] = json!("not-a-file.stl");
    start(&api, writer, &invalid, 422).await;
    let invalid = json!({"start_id": "not-a-UUID", "location_id": Uuid::new_v4(), "title": IDEA});
    start(&api, writer, &invalid, 422).await;
    let mut oversized = idea(Uuid::new_v4());
    oversized["title"] = json!(" ".repeat(100_000));
    start(&api, writer, &oversized, 413).await;
    assert_eq!(get(&api, writer, "").await["projects"], json!([]));
}

#[tokio::test]
async fn a_start_requires_the_mutation_header_and_the_current_profile_scope_even_on_retry() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let idea = idea(local::location(&api, writer).await);
    let missing = request(&api, writer, &idea)
        .header("X-Prism3D-Upload", "1")
        .header(SCOPE, writer.to_string())
        .send()
        .await
        .unwrap();
    response_json(missing, 403).await;
    let missing = request(&api, writer, &idea)
        .header(MUTATION, "1")
        .send()
        .await
        .unwrap();
    response_json(missing, 412).await;
    assert_eq!(get(&api, writer, "").await["projects"], json!([]));

    let saved = start(&api, writer, &idea, 201).await;
    let stale = request(&api, Uuid::new_v4(), &idea)
        .header(MUTATION, "1")
        .header(SCOPE, writer.to_string())
        .send()
        .await
        .unwrap();
    response_json(stale, 412).await;
    assert_eq!(start(&api, writer, &idea, 200).await, saved);
    assert_eq!(
        get(&api, writer, "").await["projects"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn concurrent_starts_share_one_profile_receipt_and_bind_the_normalized_intent() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let idea = idea(local::location(&api, writer).await);
    let mut normalized = idea.clone();
    normalized["title"] = json!(IDEA);
    normalized["source_url"] = json!(SOURCE);
    normalized["creator"] = json!("Idea Maker");
    normalized["license"] = json!("CC BY");
    let send = |idea: &Value| {
        request(&api, writer, idea)
            .header(MUTATION, "1")
            .header(SCOPE, writer.to_string())
            .send()
    };
    let (a, b) = tokio::join!(send(&idea), send(&normalized));
    let (a, b) = (a.unwrap(), b.unwrap());
    let (created, replay) = if a.status() == 201 { (a, b) } else { (b, a) };
    let saved = response_json(created, 201).await;
    assert_eq!(response_json(replay, 200).await, saved);
    let projects: i64 = owner_sql!(
        api.pool(),
        sqlx::query_scalar("select count(*) from projects"),
        fetch_one
    )
    .unwrap();
    assert_eq!(projects, 1);
    for (field, changed) in [
        ("title", json!("Another shelf")),
        ("source_url", json!("https://example.test/elsewhere")),
        ("creator", Value::Null),
        ("license", json!("CC0")),
        ("location_id", json!(Uuid::new_v4())),
    ] {
        let mut changed_idea = normalized.clone();
        changed_idea[field] = changed;
        start(&api, writer, &changed_idea, 409).await;
    }
    let other = start(&api, Uuid::new_v4(), &idea, 201).await;
    assert_ne!(uuid(&other["project_id"]), uuid(&saved["project_id"]));
}

#[tokio::test]
async fn a_missing_location_leaves_no_project_and_a_reviewed_destination_can_retry() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let mut idea = idea(Uuid::new_v4());
    start(&api, writer, &idea, 409).await;
    assert_eq!(get(&api, writer, "").await["projects"], json!([]));
    idea["location_id"] = json!(local::location(&api, writer).await);
    let saved = start(&api, writer, &idea, 201).await;
    assert_eq!(start(&api, writer, &idea, 200).await, saved);
}

#[tokio::test]
async fn failure_to_save_the_start_receipt_rolls_back_the_project() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let idea = idea(local::location(&api, writer).await);
    let (refuse, allow) = match api.pool().engine() {
        project_service::Engine::Postgres => (
            "alter table project_starters add constraint refuse_start check (false)",
            "alter table project_starters drop constraint refuse_start",
        ),
        project_service::Engine::Sqlite => (
            "create trigger refuse_start before insert on project_starters
             begin select raise(abort, 'fixture refused the receipt'); end",
            "drop trigger refuse_start",
        ),
    };
    owner_sql!(api.pool(), sqlx::query(refuse), execute).unwrap();
    start(&api, writer, &idea, 500).await;
    let projects: i64 = owner_sql!(
        api.pool(),
        sqlx::query_scalar("select count(*) from projects"),
        fetch_one
    )
    .unwrap();
    assert_eq!(projects, 0);
    owner_sql!(api.pool(), sqlx::query(allow), execute).unwrap();
    start(&api, writer, &idea, 201).await;
}

#[tokio::test]
async fn grouped_intake_attaches_real_files_without_replacing_the_starter_summary() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let editor = Uuid::new_v4();
    let location = local::location(&api, writer).await;
    let idea = idea(location);
    let started = start(&api, writer, &idea, 201).await;
    let id = uuid(&started["project_id"]);
    let path = format!("/{id}");
    let project = get(&api, editor, &path).await;
    let entry = Uuid::new_v4();
    let history = get(&api, editor, &format!("{path}/files")).await;
    let credit = json!({
        "creator": "File Maker", "source_url": "https://files.example.test/bracket", "license": "CC0",
    });
    let plan = json!({
        "import_id": Uuid::new_v4(), "location_id": location,
        "destination": {"type": "existing", "project_id": id,
            "location_revision": project["location_revision"], "generation": history["generation"]},
        "entries": [{"id": entry, "target": {"type": "project"}, "attribution": credit}],
    });
    let form = Form::new().text("plan", plan.to_string()).part(
        entry.to_string(),
        Part::bytes(b"model".to_vec()).file_name("bracket.STEP"),
    );
    let saved = response_json(grouped::send(&api, editor, form).await, 201).await;
    assert_eq!(saved["project_id"], id.to_string());
    let after = get(&api, writer, &path).await;
    assert_summary(&after, 1);
    assert_eq!(
        get(&api, writer, "?extension=step").await["projects"],
        json!([after])
    );
    assert_eq!(
        get(&api, writer, "?extension=stl").await["projects"],
        json!([])
    );
    let history = get(&api, writer, &format!("{path}/files")).await;
    assert_eq!(history["generation"], 2);
    let file = &history["files"][0];
    assert_eq!(file["id"], saved["entries"][0]["file_id"]);
    let revision = &file["revisions"][0];
    assert_eq!(revision["id"], saved["entries"][0]["revision_id"]);
    assert_eq!(revision["attribution"]["user"], credit);
    assert_eq!(revision["file_name"], "bracket.STEP");
    let manifest = get(&api, writer, &format!("{path}/project.json")).await;
    assert_eq!(manifest["project_id"], id.to_string());
    assert_eq!(manifest["source_url"], SOURCE);
    assert_eq!(manifest["creator"], "Idea Maker");
    assert_eq!(manifest["license"], "CC BY");
    assert_eq!(manifest["files"][0]["attribution"]["user"], credit);
    assert_eq!(start(&api, writer, &idea, 200).await, started);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn an_empty_starter_moves_and_replays_after_the_original_location_is_removed() {
    let storage = Rustfs::start().await;
    let mut case = moves::LibraryMove::start(&storage, &storage.server.endpoint).await;
    let writer = case.writer;
    let destination = case.project["location_id"].clone();
    let idea = idea(uuid(&case.archive));
    let receipt = start(&case.api, writer, &idea, 201).await;
    let id = uuid(&receipt["project_id"]);
    case.project = get(&case.api, writer, &format!("/{id}")).await;
    let moved = case.move_to(writer, &case.project, &destination, 200).await;
    assert_eq!(moved["id"], id.to_string());
    assert_eq!(moved["location_id"], destination);
    assert_ne!(
        moved["location_revision"],
        case.project["location_revision"]
    );
    assert_summary(&moved, 0);

    let settings = settings::read(&case.api, writer).await;
    settings::save(
        &case.api,
        Some(writer),
        json!({
            "action": "remove", "id": case.archive, "revision": settings["revision"],
        }),
        200,
    )
    .await;
    assert_eq!(start(&case.api, writer, &idea, 200).await, receipt);
    let mut changed = idea;
    changed["location_id"] = destination;
    start(&case.api, writer, &changed, 409).await;
}

async fn snapshot_request(api: &Api, writer: Uuid, resource: &str, body: Value) -> Value {
    let response = api
        .client
        .post(format!("{}{resource}", api.endpoint))
        .header("X-Prism3D-Profile", writer.to_string())
        .header("X-Prism3D-Role", "user")
        .json(&body)
        .send()
        .await
        .unwrap();
    response_json(response, 201).await
}

#[tokio::test]
async fn restoring_an_empty_snapshot_copies_its_summary_without_a_start_receipt_or_revision() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let idea = idea(local::location(&api, writer).await);
    let receipt = start(&api, writer, &idea, 201).await;
    let id = uuid(&receipt["project_id"]);
    let project = get(&api, writer, &format!("/{id}")).await;
    let route = format!("/{id}/snapshots");
    let snapshot = snapshot_request(
        &api,
        writer,
        &route,
        json!({
            "request_id": Uuid::new_v4(), "name": "Empty snapshot", "generation": 1,
        }),
    )
    .await;
    let restored = snapshot_request(&api, writer, &format!("{route}/{}/restore", uuid(&snapshot["id"])), json!({
        "request_id": Uuid::new_v4(), "title": IDEA, "location_revision": project["location_revision"],
    })).await;
    let fork = uuid(&restored["project_id"]);
    assert_ne!(fork, id);
    assert_summary(&get(&api, writer, &format!("/{fork}")).await, 0);
    assert_eq!(start(&api, writer, &idea, 200).await, receipt);
}
