use super::device_save::{ready_device, rotate_binding_during_storage};
use super::saved_slice::{
    DESIGN, PLATE, RESULT, expire_job, get, history, prepared_slice, read_recipe, recipe, response,
};
use super::*;

const SAVE: &str = "/api/slicer/results/save";
const DEVICE: &str = "/api/slicer/results/save-device";
const LIBRARY: &str = "/api/projects/library";
const NEXT_JOB: Uuid = Uuid::from_u128(22);
const NEW_PLATE: Uuid = Uuid::from_u128(23);

#[tokio::test]
async fn library_batch_keeps_exact_revisions_from_multiple_jobs_after_expiry() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        submit_plate(
            api,
            json!({"library": design}),
            NEXT_JOB,
            NEW_PLATE,
            b"other",
        )
        .await;
        let before = history(api, project).await;
        let intent = library_batch(
            &design["project"],
            json!([
                item(NEXT_JOB, NEW_PLATE, 1, "First"),
                item(JOB, SECOND, 2, "Second")
            ]),
        );
        let (a, b) = tokio::join!(save(api, &intent), save(api, &intent));
        assert_eq!(a, b);
        assert_eq!(a["project_id"], design["project"]);
        assert_eq!(a["source_revision_id"], design["revision"]);
        assert_eq!(
            picks(&a),
            vec![json!([NEXT_JOB, NEW_PLATE]), json!([JOB, SECOND])]
        );
        let listing = history(api, project).await;
        assert_eq!(
            listing["generation"],
            before["generation"].as_i64().unwrap() + 1
        );
        assert_eq!(listing["files"].as_array().unwrap().len(), 3);
        assert_eq!(
            source_bytes(api, project, &a["revisions"][0]["revision_id"]).await,
            b"G1 X10"
        );
        let mut expected = recipe(&design);
        expected["number"] = json!(2);
        assert_eq!(
            read_recipe(api, project, &a["revisions"][1]["revision_id"]).await,
            expected
        );

        expire_job(&f).await;
        assert_eq!(save(api, &intent).await, a);
        let mut changed = intent.clone();
        changed["items"].as_array_mut().unwrap().swap(0, 1);
        reject(
            api,
            json_request(SAVE, changed),
            StatusCode::CONFLICT,
            "stale_attempt",
        )
        .await;
        assert_eq!(history(api, project).await, listing);
    }
}

#[tokio::test]
async fn library_batches_keep_the_cross_project_source_without_local_derivation() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let other = create_project(api).await;
        let other_design = library_source(api, &other).await["library"].clone();
        submit_plate(
            api,
            json!({"library": other_design}),
            NEXT_JOB,
            NEW_PLATE,
            PLATE,
        )
        .await;

        // Saving in both directions exercises both writer lock orderings,
        // regardless of the IDs assigned to the two projects.
        for (source, destination, job, plate, bytes) in [
            (&design, &other_design, JOB, SECOND, RESULT),
            (&other_design, &design, NEXT_JOB, NEW_PLATE, b"G1 X10"),
        ] {
            let source_project = source["project"].as_str().unwrap();
            let target = destination["project"].as_str().unwrap();
            let source_before = history(api, source_project).await;
            let target_before = history(api, target).await;
            let intent = library_batch(
                &destination["project"],
                json!([item(job, plate, 2, "Second")]),
            );
            let saved = save(api, &intent).await;
            assert_eq!(saved["project_id"], destination["project"]);
            assert_eq!(saved["source_revision_id"], source["revision"]);
            assert_eq!(picks(&saved), vec![json!([job, plate])]);

            let listing = history(api, target).await;
            assert_eq!(listing["files"].as_array().unwrap().len(), 2);
            let sliced = by_kind(&listing, "sliced");
            let id = &saved["revisions"][0]["revision_id"];
            assert_eq!(sliced["revisions"].as_array().unwrap().len(), 1);
            assert_eq!(&sliced["revisions"][0]["id"], id);
            assert_eq!(sliced["revisions"][0]["derivation"], Value::Null);
            assert_eq!(read_recipe(api, target, id).await["source"], *source);
            assert_eq!(source_bytes(api, target, id).await, bytes);
            assert_eq!(listing["files"][0], target_before["files"][0]);
            assert_eq!(history(api, source_project).await, source_before);
        }
    }
}

#[tokio::test]
async fn batch_refuses_mixed_sources_and_foreign_or_missing_results_without_writes() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let replacement = another_design_revision(api, &design).await;
        submit_plate(
            api,
            json!({"library": replacement}),
            NEXT_JOB,
            NEW_PLATE,
            PLATE,
        )
        .await;
        let before = history(api, project).await;
        let intent = library_batch(
            &design["project"],
            json!([
                item(JOB, SECOND, 2, "Second"),
                item(NEXT_JOB, NEW_PLATE, 1, "First")
            ]),
        );
        reject(
            api,
            json_request(SAVE, intent.clone()),
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid",
        )
        .await;
        let mut missing = intent.clone();
        missing["items"][1]["plate"] = json!(Uuid::new_v4());
        reject(
            api,
            json_request(SAVE, missing),
            StatusCode::NOT_FOUND,
            "not_found",
        )
        .await;
        let mut foreign = json_request(SAVE, intent);
        foreign.headers_mut().insert(
            "x-prism3d-profile",
            Uuid::new_v4().to_string().parse().unwrap(),
        );
        reject(api, foreign, StatusCode::NOT_FOUND, "not_found").await;
        assert_eq!(history(api, project).await, before);
    }
}

#[tokio::test]
async fn distinct_plates_require_distinct_results_and_ordinals_and_at_most_sixteen_items() {
    let (f, design) = prepared_slice(None).await;
    let one = item(JOB, SECOND, 2, "Second");
    let invalid = [
        json!([]),
        json!([one, item(JOB, SECOND, 1, "Duplicate")]),
        json!([one, item(JOB, FIRST, 2, "Duplicate ordinal")]),
        json!([item(JOB, SECOND, 0, "Invalid ordinal")]),
        json!(
            (1..=17)
                .map(|i| item(JOB, Uuid::from_u128(u128::from(i)), i, "Plate"))
                .collect::<Vec<_>>()
        ),
    ];
    for items in invalid {
        let intent = library_batch(&design["project"], items);
        reject(
            &f.api,
            json_request(SAVE, intent),
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid",
        )
        .await;
    }
    let project = design["project"].as_str().unwrap();
    assert_eq!(
        history(&f.api, project).await["files"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn a_reslice_appends_to_an_explicit_legacy_parent_with_new_editor_plate_identity() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let legacy = json_request(
            &format!("/api/slicer/jobs/{JOB}/{SECOND}/save"),
            json!({"save_id":Uuid::new_v4(), "destination": project, "name": "Historical"}),
        );
        let (_, parent) = response(api, legacy, StatusCode::OK).await;
        submit_plate(api, json!({"library": design}), NEXT_JOB, NEW_PLATE, PLATE).await;
        let intent = reslice(&design, NEXT_JOB, NEW_PLATE, 2, &parent);
        let saved = save(api, &intent).await;
        let id = &saved["revisions"][0]["revision_id"];
        let listing = history(api, project).await;
        assert_eq!(listing["files"].as_array().unwrap().len(), 2);
        let original = revision(&listing, &parent);
        let next = revision(&listing, id);
        assert_eq!(next["parent_revision_id"], parent);
        assert_eq!(next["derivation"], original["derivation"]);
        assert_eq!(next["attribution"]["method"], "server_slice");
        assert_eq!(
            next["attribution"]["source_credits"],
            original["attribution"]["source_credits"]
        );
        assert_eq!(source_bytes(api, project, &parent).await, RESULT);
        assert_eq!(source_bytes(api, project, id).await, b"G1 X10");
    }
}

#[tokio::test]
async fn a_parent_must_be_a_same_project_sliced_recipe_for_the_same_exact_input() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let saved = save(
            api,
            &library_batch(
                &design["project"],
                json!([item(JOB, SECOND, 2, "Historical")]),
            ),
        )
        .await;
        let parent = &saved["revisions"][0]["revision_id"];
        let other = create_project(api).await;
        let mut cross_project = reslice(&design, JOB, SECOND, 2, parent);
        cross_project["destination"] = other["id"].clone();
        let before = history(api, project).await;
        for intent in [
            reslice(&design, JOB, FIRST, 2, parent), // changed prepared bytes
            reslice(&design, JOB, SECOND, 1, parent), // wrong ordinal even if input bytes agree
            reslice(&design, JOB, SECOND, 2, &design["revision"]), // model, not a sliced recipe
            cross_project,
        ] {
            reject(
                api,
                json_request(SAVE, intent),
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid",
            )
            .await;
        }
        assert_eq!(history(api, project).await, before);
        assert_eq!(
            history(api, other["id"].as_str().unwrap()).await["files"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}

#[tokio::test]
async fn a_reslice_does_not_bypass_an_active_file_lock() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let saved = save(
            api,
            &library_batch(
                &design["project"],
                json!([item(JOB, SECOND, 2, "Historical")]),
            ),
        )
        .await;
        let parent = &saved["revisions"][0]["revision_id"];
        let before = history(api, project).await;
        let file = by_kind(&before, "sliced")["id"].as_str().unwrap();
        let path = format!("{LIBRARY}/{project}/files/{file}/lock/{}", Uuid::new_v4());
        let lock = |method| send(&path).method(method).body(Body::empty()).unwrap();
        response(api, lock(Method::PUT), StatusCode::OK).await;
        let intent = reslice(&design, JOB, SECOND, 2, parent);
        reject(
            api,
            json_request(SAVE, intent.clone()),
            StatusCode::CONFLICT,
            "stale_attempt",
        )
        .await;
        assert_eq!(history(api, project).await, before);
        assert_eq!(
            request(api, lock(Method::DELETE)).await.0,
            StatusCode::NO_CONTENT
        );
        let saved = save(api, &intent).await;
        assert_eq!(
            revision(
                &history(api, project).await,
                &saved["revisions"][0]["revision_id"]
            )["parent_revision_id"],
            *parent
        );
    }
}

#[tokio::test]
async fn device_batch_saves_the_original_once_and_replays_both_result_revisions() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let plan = device_plan(json!({"type":"new","title":"Device assembly"}));
        let (first, second) = tokio::join!(
            response(api, upload(&plan, DESIGN), StatusCode::OK),
            response(api, upload(&plan, DESIGN), StatusCode::OK),
        );
        let saved = first.1;
        assert_eq!(saved, second.1);
        assert_eq!(
            picks(&saved),
            vec![json!([JOB, FIRST]), json!([JOB, SECOND])]
        );
        let project = saved["project_id"].as_str().unwrap();
        let listing = history(api, project).await;
        let original = &saved["source_revision_id"];
        assert_eq!(listing["generation"], 1);
        assert_eq!(listing["files"].as_array().unwrap().len(), 3);
        assert_eq!(source_bytes(api, project, original).await, DESIGN);
        for (item, bytes) in saved["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .zip([b"G1 X10".as_slice(), RESULT])
        {
            let id = &item["revision_id"];
            assert_eq!(
                revision(&listing, id)["derivation"]["revision_ids"],
                json!([original])
            );
            assert_eq!(source_bytes(api, project, id).await, bytes);
        }
        expire_job(&f).await;
        reject(
            api,
            upload(&plan, b"changed source"),
            StatusCode::CONFLICT,
            "stale_attempt",
        )
        .await;
        assert_eq!(
            response(api, upload(&plan, DESIGN), StatusCode::OK).await.1,
            saved
        );
        assert_eq!(history(api, project).await, listing);
        assert_eq!(
            response(api, get(LIBRARY), StatusCode::OK).await.1["projects"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}

#[tokio::test]
async fn failure_inserting_the_second_result_rolls_back_the_first_and_device_source() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let f = ready_device(database).await;
        let api = &f.api;
        let target = create_project(api).await;
        let project = target["id"].as_str().unwrap();
        let plan = device_plan(json!({"type":"existing","project_id":project}));
        let before = history(api, project).await;
        set_insert_failure(&f, database, true).await;
        reject(
            api,
            upload(&plan, DESIGN),
            StatusCode::SERVICE_UNAVAILABLE,
            "dependency",
        )
        .await;
        assert_eq!(history(api, project).await, before);
        set_insert_failure(&f, database, false).await;
        let (_, saved) = response(api, upload(&plan, DESIGN), StatusCode::OK).await;
        assert_eq!(saved["project_id"], target["id"]);
        let after = history(api, project).await;
        assert_eq!(
            after["generation"],
            before["generation"].as_i64().unwrap() + 1
        );
        assert_eq!(after["files"].as_array().unwrap().len(), 4);
    }
}

#[tokio::test]
async fn a_batch_cannot_commit_after_its_destination_writer_binding_changes() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let intent = library_batch(
            &design["project"],
            json!([item(JOB, FIRST, 1, "First"), item(JOB, SECOND, 2, "Second")]),
        );
        let before = history(api, project).await;
        rotate_binding_during_storage(&f, database).await;
        reject(
            api,
            json_request(SAVE, intent.clone()),
            StatusCode::CONFLICT,
            "stale_attempt",
        )
        .await;
        assert_eq!(history(api, project).await, before);
        let saved = save(api, &intent).await;
        assert_eq!(saved["source_revision_id"], design["revision"]);
        assert_eq!(
            history(api, project).await["files"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
    }
}

fn item(job: Uuid, plate: Uuid, number: u32, name: &str) -> Value {
    json!({"job":job, "plate":plate, "number":number, "name":name})
}

fn library_batch(destination: &Value, items: Value) -> Value {
    json!({"save_id":Uuid::new_v4(), "destination": destination, "items": items})
}

fn reslice(design: &Value, job: Uuid, plate: Uuid, number: u32, parent: &Value) -> Value {
    let mut next = item(job, plate, number, "New settings");
    next["parent_revision_id"] = parent.clone();
    library_batch(&design["project"], json!([next]))
}

fn device_plan(destination: Value) -> Value {
    json!({"save_id":Uuid::new_v4(), "destination":destination, "items":[
        item(JOB, FIRST, 1, "First"), item(JOB, SECOND, 2, "Second")
    ]})
}

fn upload(plan: &Value, bytes: &[u8]) -> Request {
    form(
        DEVICE,
        &[
            ("plan", plan.to_string().as_bytes(), None),
            ("source", bytes, Some("assembly.3mf")),
        ],
    )
}

async fn save(api: &Router, intent: &Value) -> Value {
    response(api, json_request(SAVE, intent.clone()), StatusCode::OK)
        .await
        .1
}

async fn reject(api: &Router, req: Request, status: StatusCode, code: &str) {
    assert_eq!(response(api, req, status).await.1, json!({"code":code}));
}

fn picks(saved: &Value) -> Vec<Value> {
    saved["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| json!([entry["job"], entry["plate"]]))
        .collect()
}

fn revision<'a>(listing: &'a Value, value: &Value) -> &'a Value {
    listing["files"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|file| file["revisions"].as_array().unwrap())
        .find(|revision| &revision["id"] == value)
        .unwrap()
}

fn by_kind<'a>(listing: &'a Value, kind: &str) -> &'a Value {
    listing["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["kind"] == kind)
        .unwrap()
}

async fn source_bytes(api: &Router, project: &str, revision: &Value) -> Vec<u8> {
    let revision = revision.as_str().unwrap();
    let (status, data) = request(
        api,
        get(&format!(
            "{LIBRARY}/{project}/revisions/{revision}/original"
        )),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    data
}

async fn another_design_revision(api: &Router, design: &Value) -> Value {
    let project = design["project"].as_str().unwrap();
    let (_, revised) = response(
        api,
        form(
            &format!("{LIBRARY}/{project}/files"),
            &[
                ("save_id", Uuid::new_v4().to_string().as_bytes(), None),
                (
                    "parent_revision_id",
                    design["revision"].as_str().unwrap().as_bytes(),
                    None,
                ),
                ("file", DESIGN, Some("part.3mf")),
            ],
        ),
        StatusCode::CREATED,
    )
    .await;
    json!({"project":project, "file":design["file"], "revision":revised["revision_id"]})
}

async fn submit_plate(api: &Router, source: Value, job: Uuid, plate: Uuid, bytes: &[u8]) {
    let mut request_plan = plan(source);
    request_plan["id"] = json!(job);
    let description = json!({"request":request_plan, "plates":[{
        "id":plate, "encoding":"stl", "input_bytes":bytes.len(), "checksum": <[u8; 32]>::from(Sha256::digest(bytes))
    }]}).to_string();
    response(
        api,
        form(
            "/api/slicer/jobs",
            &[
                ("plan", description.as_bytes(), None),
                (&plate.to_string(), bytes, Some("plate.stl")),
            ],
        ),
        StatusCode::OK,
    )
    .await;
    let path = format!("/api/slicer/jobs/{job}/{plate}/download");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (status, output) = request(api, get(&path)).await;
            if status == StatusCode::OK {
                assert_eq!(output, b"G1 X10");
                break;
            }
            assert_eq!(status, StatusCode::NOT_FOUND);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

async fn set_insert_failure(f: &Fixture, database: Option<&test_support::Postgres>, fail: bool) {
    // Fail the second slice row after the ordinary device source and first slice
    // have already been written within the same transaction.
    if let Some(database) = database {
        let sql = if fail {
            "create function fail_second() returns trigger language plpgsql as $$
                begin
                    if new.slice_plate_id = '00000000-0000-0000-0000-000000000004' then
                        raise exception 'fixture failure';
                    end if;
                    return new;
                end $$;
             create trigger fail_second before insert on project_file_revisions
                 for each row execute function fail_second();"
        } else {
            "drop trigger fail_second on project_file_revisions; drop function fail_second();"
        };
        sqlx::raw_sql(sql).execute(&database.pool).await.unwrap();
    } else {
        let options =
            sqlx::sqlite::SqliteConnectOptions::new().filename(f.root.join("projects.sqlite3"));
        let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
        let sql = if fail {
            "create trigger fail_second before insert on project_file_revisions
             when new.slice_plate_id=x'00000000000000000000000000000004'
             begin select raise(abort, 'fixture failure'); end"
        } else {
            "drop trigger fail_second"
        };
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
}
