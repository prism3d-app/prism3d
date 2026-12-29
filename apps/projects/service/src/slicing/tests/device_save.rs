//! Exercise the released multipart boundary and the permanent Library together.
use super::saved_slice::{DESIGN, RESULT, RecipeTool, get, history, read_recipe, recipe, response};
use super::*;

const ORIGIN: &str = "original.3MF";
const LIBRARY: &str = "/api/projects/library";

#[tokio::test]
async fn a_new_device_save_keeps_the_original_and_exact_selected_plate_in_one_generation() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let baseline = create_project(api).await;
        let plan = to_new();
        // Racing identical deliveries must both resolve the same project, with
        // neither a second project nor a second pair of revisions.
        let (first, second) = tokio::join!(
            response(api, pair(&plan), StatusCode::OK),
            response(api, pair(&plan), StatusCode::OK),
        );
        let saved = first.1;
        assert_eq!(second.1, saved);
        let project = saved["project_id"].as_str().unwrap();
        let (_, detail) = response(api, get(&format!("{LIBRARY}/{project}")), StatusCode::OK).await;
        assert_eq!(detail["title"], "Device design");
        assert_eq!(detail["location_id"], baseline["location_id"]);
        assert_eq!(detail["revision_id"], saved["source_revision_id"]);
        assert_eq!(projects(api).await.len(), 2);
        let listing = history(api, project).await;
        assert_eq!(listing["generation"], 1);
        assert_eq!(listing["models"].as_array().unwrap().len(), 1);
        assert_eq!(listing["files"].as_array().unwrap().len(), 2);
        assert_pair(api, &saved, &listing, &listing["models"][0]["id"]).await;
    }
}

#[tokio::test]
async fn an_existing_device_save_adds_two_files_without_changing_the_old_revisions() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let target = create_project(api).await;
        let project = target["id"].as_str().unwrap();
        let before = history(api, project).await;
        let plan = to_existing(&target["id"]);
        let (_, saved) = response(api, pair(&plan), StatusCode::OK).await;
        assert_eq!(saved["project_id"], target["id"]);
        assert_eq!(response(api, pair(&plan), StatusCode::OK).await.1, saved);
        let after = history(api, project).await;
        assert_eq!(after["files"].as_array().unwrap().len(), 3);
        assert!(
            after["files"]
                .as_array()
                .unwrap()
                .contains(&before["files"][0])
        );
        assert_eq!(
            after["generation"],
            before["generation"].as_i64().unwrap() + 1
        );
        assert_pair(api, &saved, &after, &Value::Null).await;
    }
}

#[tokio::test]
async fn a_device_receipt_is_bound_to_original_bytes_filename_destination_name_and_plate() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        // Every prepared byte and setting, as well as the output, is
        // identical for these two plates. The plate identity still matters.
        let (engine, engines) = tool();
        let f = with_projects(
            Selection::Sqlite("slicer.sqlite3".into()),
            engines,
            database,
        )
        .await;
        let api = &f.api;
        wait_for(api, "installed").await;
        engine.finish.notify_one();
        assert_eq!(
            request(api, submission(json!({"device": Uuid::new_v4()})))
                .await
                .0,
            StatusCode::OK
        );
        ready(api, SECOND).await;
        let plan = to_new();
        let (_, saved) = response(api, pair(&plan), StatusCode::OK).await;
        ready(api, FIRST).await;
        for upload in [
            form_for(SECOND, &plan, ORIGIN, b"not even a valid 3MF"),
            form_for(SECOND, &plan, "renamed.3mf", DESIGN),
            form_for(FIRST, &plan, ORIGIN, DESIGN),
            pair(&changed(&plan, "name", json!("Other plate result"))),
            pair(&changed(
                &plan,
                "destination",
                json!({"type":"new","title":"Other"}),
            )),
            pair(&changed(
                &plan,
                "destination",
                json!({"type":"existing","project_id":saved["project_id"]}),
            )),
        ] {
            refusal(api, upload, StatusCode::CONFLICT, "stale_attempt").await;
        }
        assert_eq!(projects(api).await.len(), 1);
        assert_eq!(response(api, pair(&plan), StatusCode::OK).await.1, saved);
    }
}

#[tokio::test]
async fn a_conflicting_result_rolls_back_the_original_and_project() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let target = create_project(api).await;
        let project = target["id"].as_str().unwrap();
        let plan = to_new();
        let key = plan["save_id"].as_str().unwrap().as_bytes();
        let occupied = form(
            &format!("{LIBRARY}/{project}/files"),
            &[
                ("save_id", key, None),
                ("file", RESULT, Some("Sliced.gcode")),
            ],
        );
        response(api, occupied, StatusCode::CREATED).await;
        let before = history(api, project).await;
        refusal(api, pair(&plan), StatusCode::CONFLICT, "stale_attempt").await;
        let existing = changed(
            &plan,
            "destination",
            to_existing(&target["id"])["destination"].clone(),
        );
        refusal(api, pair(&existing), StatusCode::CONFLICT, "stale_attempt").await;
        assert_eq!(projects(api).await.len(), 1);
        assert_eq!(history(api, project).await, before);
        let (_, recovered) = response(api, pair(&to_new()), StatusCode::OK).await;
        assert_ne!(recovered["project_id"], target["id"]);
        assert_eq!(projects(api).await.len(), 2);
    }
}

#[tokio::test]
async fn a_device_save_refuses_untrusted_requests_without_a_partial_write() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let plan = to_new();
        let mut foreign = pair(&plan);
        foreign.headers_mut().insert(
            "x-prism3d-profile",
            Uuid::new_v4().to_string().parse().unwrap(),
        );
        refusal(api, foreign, StatusCode::NOT_FOUND, "not_found").await;
        let mut unmarked = pair(&plan);
        unmarked.headers_mut().remove("x-prism3d-upload");
        refusal(api, unmarked, StatusCode::FORBIDDEN, "forbidden").await;
        let missing = form_for(Uuid::new_v4(), &plan, ORIGIN, DESIGN);
        refusal(api, missing, StatusCode::NOT_FOUND, "not_found").await;
        for upload in [
            pair(&changed(&plan, "output_format", json!("bgcode"))),
            form_for(SECOND, &plan, "forged.gcode", RESULT),
            form_for(SECOND, &plan, ORIGIN, b"invalid 3MF"),
        ] {
            refusal(api, upload, StatusCode::UNPROCESSABLE_ENTITY, "invalid").await;
        }
        assert!(projects(api).await.is_empty());
        response(api, pair(&plan), StatusCode::OK).await;
    }
}

#[tokio::test]
async fn a_device_save_can_retry_the_same_pair_after_library_storage_recovers() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let marker = f.root.join("library/.prism3d-storage");
        let offline = f.root.join("offline");
        tokio::fs::rename(&marker, &offline).await.unwrap();
        let plan = to_new();
        refusal(
            &f.api,
            pair(&plan),
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency",
        )
        .await;
        assert!(projects(&f.api).await.is_empty());
        tokio::fs::rename(offline, marker).await.unwrap();
        let (_, saved) = response(&f.api, pair(&plan), StatusCode::OK).await;
        assert_eq!(response(&f.api, pair(&plan), StatusCode::OK).await.1, saved);
        assert_eq!(projects(&f.api).await.len(), 1);
    }
}

#[tokio::test]
async fn an_existing_device_save_refuses_a_writer_binding_changed_during_storage() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let project = create_project(api).await;
        let id = project["id"].as_str().unwrap();
        let before = history(api, id).await;
        rotate_binding_during_storage(&f, database).await;
        let plan = to_existing(&project["id"]);
        refusal(api, pair(&plan), StatusCode::CONFLICT, "stale_attempt").await;
        assert_eq!(history(api, id).await, before);
        let (_, detail) = response(api, get(&format!("{LIBRARY}/{id}")), StatusCode::OK).await;
        assert_eq!(
            detail["location_revision"],
            "02020202-0202-0202-0202-020202020202"
        );
        let (_, saved) = response(api, pair(&plan), StatusCode::OK).await;
        assert_eq!(saved["project_id"], project["id"]);
        assert_eq!(history(api, id).await["files"].as_array().unwrap().len(), 3);
    }
}

pub(super) async fn rotate_binding_during_storage(
    f: &Fixture,
    database: Option<&test_support::Postgres>,
) {
    // The cleanup journal is written after write admission via a separate
    // connection. Rotate placement evidence at that point, not before the
    // save has captured the writer it will use. A second rotation is a no-op.
    if let Some(database) = database {
        sqlx::raw_sql(
            "create function rotate_binding() returns trigger language plpgsql as $$
                begin
                    update projects set location_revision='02020202-0202-0202-0202-020202020202';
                    return new;
                end $$;
             create trigger rotate_binding after insert on project_storage_cleanup
                 for each row execute function rotate_binding();",
        )
        .execute(&database.pool)
        .await
        .unwrap();
    } else {
        let options =
            sqlx::sqlite::SqliteConnectOptions::new().filename(f.root.join("projects.sqlite3"));
        let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
        sqlx::query(
            "create trigger rotate_binding after insert on project_storage_cleanup begin
                update projects set location_revision=x'02020202020202020202020202020202';
             end",
        )
        .execute(&pool)
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn a_library_job_cannot_enter_the_device_save_path() {
    let (f, design) = saved_slice::prepared_slice(None).await;
    refusal(
        &f.api,
        pair(&to_existing(&design["project"])),
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid",
    )
    .await;
    let files = history(&f.api, design["project"].as_str().unwrap()).await;
    assert_eq!(files["files"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_device_job_cannot_save_a_result_without_its_original() {
    let f = ready_device(None).await;
    let target = create_project(&f.api).await;
    let path = format!("/api/slicer/jobs/{JOB}/{SECOND}/save");
    let intent = json!({"destination":target["id"],"name":"Part","save_id":Uuid::new_v4()});
    refusal(
        &f.api,
        json_request(&path, intent),
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid",
    )
    .await;
    let files = history(&f.api, target["id"].as_str().unwrap()).await;
    assert_eq!(files["files"].as_array().unwrap().len(), 1);
}

pub(super) async fn ready_device(database: Option<&test_support::Postgres>) -> Fixture {
    let mut engines = Engines::new();
    engines.insert(Server::PrusaSlicer, Arc::new(RecipeTool));
    let f = with_projects(
        Selection::Sqlite("slicer.sqlite3".into()),
        engines,
        database,
    )
    .await;
    wait_for(&f.api, "installed").await;
    saved_slice::submit_recipe(&f.api, json!({"device": Uuid::new_v4()})).await;
    f
}

async fn assert_pair(api: &Router, saved: &Value, listing: &Value, model: &Value) {
    let project = saved["project_id"].as_str().unwrap();
    let source = file_with(listing, &saved["source_revision_id"]);
    let result = file_with(listing, &saved["revision_id"]);
    assert_eq!(source["kind"], "print");
    assert_eq!(source["file_name"], ORIGIN);
    assert_eq!(result["kind"], "sliced");
    assert_eq!(result["file_name"], "Sliced.gcode");
    assert_eq!(&source["model_id"], model);
    assert_eq!(&result["model_id"], model);
    assert_eq!(
        result["revisions"][0]["derivation"],
        json!({"revision_ids":[saved["source_revision_id"]],"tool":null,"settings":null})
    );
    let design = json!({
        "project": saved["project_id"], "file": source["id"], "revision": saved["source_revision_id"]
    });
    assert_eq!(
        read_recipe(api, project, &saved["revision_id"]).await,
        recipe(&design)
    );
    for (revision, expected) in [
        (&saved["source_revision_id"], DESIGN),
        (&saved["revision_id"], RESULT),
    ] {
        let revision = revision.as_str().unwrap();
        let path = format!("{LIBRARY}/{project}/revisions/{revision}/original");
        assert_eq!(
            request(api, get(&path)).await,
            (StatusCode::OK, expected.to_vec())
        );
    }
}

fn file_with<'a>(listing: &'a Value, revision: &Value) -> &'a Value {
    listing["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| &file["revisions"][0]["id"] == revision)
        .unwrap()
}

async fn projects(api: &Router) -> Vec<Value> {
    response(api, get(LIBRARY), StatusCode::OK).await.1["projects"]
        .as_array()
        .unwrap()
        .clone()
}

fn to_new() -> Value {
    json!({"save_id":Uuid::new_v4(),"destination":{"type":"new","title":"Device design"},"name":"Sliced"})
}

fn to_existing(id: &Value) -> Value {
    json!({"save_id":Uuid::new_v4(),"destination":{"type":"existing","project_id":id},"name":"Sliced"})
}

fn changed(plan: &Value, field: &str, value: Value) -> Value {
    let mut plan = plan.clone();
    plan[field] = value;
    plan
}

fn pair(plan: &Value) -> Request {
    form_for(SECOND, plan, ORIGIN, DESIGN)
}

pub(super) fn form_for(plate: Uuid, plan: &Value, name: &str, data: &[u8]) -> Request {
    let path = format!("/api/slicer/jobs/{JOB}/{plate}/save-device");
    form(
        &path,
        &[
            ("plan", plan.to_string().as_bytes(), None),
            ("source", data, Some(name)),
        ],
    )
}

async fn refusal(api: &Router, req: Request, status: StatusCode, code: &str) {
    assert_eq!(response(api, req, status).await.1, json!({"code":code}));
}
