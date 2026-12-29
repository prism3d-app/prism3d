//! Exercise the release adapter, real temporary jobs and Projects publication
//! together. Both Library stores must preserve the same recipe and lineage.
use super::*;
use prism3d_contracts::slicer_v2::{Failure, Material};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};

const SLICE_DB: &str = "slicer.sqlite3";
pub(super) const DESIGN: &[u8] = include_bytes!("../../../../../../e2e/fixtures/inbox/hook.3mf");
pub(super) const PLATE: &[u8] = b"plate B";
pub(super) const RESULT: &[u8] = b"G1 X1";
const SETTINGS: &str = r#"{"slicer":"prusa_slicer","profiles":{"printer":"Native 0.4","process":"Quality","filaments":["PLA Blue","Support"],"overrides":{"layer_height":"0.17"}}}"#;

pub(super) struct RecipeTool;

impl Engine<VerifiedInput> for RecipeTool {
    fn availability(&self, _: &Target, _: &Settings) -> Availability {
        Availability::Available {
            version: "4.2".into(),
        }
    }

    fn slice<'a>(&'a self, plate: Plate<VerifiedInput>, _: Report<'a>) -> Invocation<'a> {
        Box::pin(async move {
            let result = if plate.id.0 == SECOND {
                RESULT
            } else {
                b"G1 X10"
            };
            Ok(Output {
                size: result.len().try_into().unwrap(),
                stream: Box::new(Toolpath(result)),
                summary: Summary {
                    format: Format::Gcode,
                    estimates: Estimates {
                        print_seconds: Some(60),
                        filaments: vec![Material {
                            total_milligrams: Some(150),
                            ..Material::default()
                        }],
                    },
                    messages: vec![],
                },
            })
        })
    }
}

struct Toolpath(&'static [u8]);

impl Stream for Toolpath {
    fn read<'a>(&'a mut self, data: &'a mut [u8]) -> Read<'a> {
        Box::pin(
            async move { std::io::Read::read(&mut self.0, data).or(Err(Failure::InvalidOutput)) },
        )
    }
}

#[tokio::test]
async fn exact_library_recipe_and_credit_survive_job_expiry() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        add_design_revision(api, &design).await;
        let before = history(api, project).await;
        let expected = recipe(&design);
        let intent = json!({"destination": project, "save_id": Uuid::new_v4(), "name": "Sliced"});
        let (_, revision) = save(api, intent.clone(), StatusCode::OK).await;
        assert_eq!(save(api, intent.clone(), StatusCode::OK).await.1, revision);
        assert_eq!(read_recipe(api, project, &revision).await, expected);

        let after = history(api, project).await;
        assert_eq!(after["files"].as_array().unwrap().len(), 2);
        // The source's two revisions, names, bytes and attribution are unchanged.
        assert_eq!(after["files"][0], before["files"][0]);
        let sliced = check_sliced(&after, &revision);
        assert_eq!(
            sliced["derivation"],
            json!({
                "revision_ids": [design["revision"]], "tool": null, "settings": null
            })
        );
        assert_eq!(
            sliced["attribution"]["source_credits"],
            json!([before["files"][0]["revisions"][0]["attribution"]])
        );
        let original = &format!(
            "/api/projects/library/{project}/revisions/{}/original",
            design["revision"].as_str().unwrap()
        );
        assert_eq!(
            request(api, get(original)).await,
            (StatusCode::OK, DESIGN.to_vec())
        );

        expire_job(&f).await;
        let (_, refused) = save(api, intent, StatusCode::NOT_FOUND).await;
        assert_eq!(refused["code"], "not_found");
        assert_eq!(read_recipe(api, project, &revision).await, expected);
        let path = format!(
            "/api/projects/library/{project}/revisions/{}/original",
            revision.as_str().unwrap()
        );
        assert_eq!(
            request(api, get(&path)).await,
            (StatusCode::OK, RESULT.to_vec())
        );
    }
}

#[tokio::test]
async fn a_snapshot_fork_keeps_recipe_evidence_but_remaps_its_local_input() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let intent = json!({"destination":project,"save_id":Uuid::new_v4(),"name":"Sliced"});
        let (_, revision) = save(api, intent, StatusCode::OK).await;
        let old = history(api, project).await;
        let fork = fork_snapshot(api, project, &old["generation"]).await;
        let fork = fork.as_str().unwrap();
        let copied = history(api, fork).await;
        let copied_id = &copied["files"][1]["revisions"][0]["id"];
        assert_ne!(copied_id, &revision);
        let copied_design = &copied["files"][0]["revisions"][0]["id"];
        assert_ne!(copied_design, &design["revision"]);
        let sliced = check_sliced(&copied, copied_id);
        assert_eq!(sliced["derivation"]["revision_ids"], json!([copied_design]));
        assert_eq!(
            sliced["attribution"],
            old["files"][1]["revisions"][0]["attribution"]
        );
        assert_eq!(read_recipe(api, fork, copied_id).await, recipe(&design));
    }
}

#[tokio::test]
async fn a_saved_slice_freezes_the_source_credit_graph() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let project = design["project"].as_str().unwrap();
        let source = design["revision"].as_str().unwrap();
        let extra = form(
            &format!("/api/projects/library/{project}/files"),
            &[
                ("save_id", Uuid::new_v4().to_string().as_bytes(), None),
                ("file", b"CAD", Some("bracket.step")),
            ],
        );
        let (_, saved) = response(api, extra, StatusCode::CREATED).await;
        let intent = json!({"destination":project,"save_id":Uuid::new_v4(),"name":"Sliced"});
        save(api, intent, StatusCode::OK).await;
        let mut annotate = json_request(
            &format!("/api/projects/library/{project}/revisions/{source}/inputs"),
            json!({"revision_ids": [saved["revision_id"]]}),
        );
        *annotate.method_mut() = Method::PUT;
        let (_, error) = response(api, annotate, StatusCode::CONFLICT).await;
        assert_eq!(error["code"], "conflict");
        assert_eq!(
            history(api, project).await["files"][0]["revisions"][0]["derivation"],
            Value::Null
        );
    }
}

#[tokio::test]
async fn an_http_save_cannot_set_recipe_fields_or_reuse_a_receipt_in_another_project() {
    let pg = test_support::postgres().await;
    for database in [None, Some(&pg)] {
        let (f, design) = prepared_slice(database).await;
        let api = &f.api;
        let other = create_project(api).await;
        let other_id = other["id"].as_str().unwrap();
        let mut intent =
            json!({"destination": other_id, "save_id": Uuid::new_v4(), "name": "Sliced"});
        let mut forged = intent.clone();
        forged["source"] = json!({"revision": other["revision_id"]});
        let (_, error) = save(api, forged, StatusCode::UNPROCESSABLE_ENTITY).await;
        assert_eq!(error["code"], "invalid");
        assert_eq!(
            history(api, other_id).await["files"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let (_, revision) = save(api, intent.clone(), StatusCode::OK).await;
        assert_eq!(read_recipe(api, other_id, &revision).await, recipe(&design));
        let written = history(api, other_id).await;
        assert_eq!(check_sliced(&written, &revision)["derivation"], Value::Null);
        intent["destination"] = design["project"].clone();
        let (_, error) = save(api, intent, StatusCode::CONFLICT).await;
        assert_eq!(error["code"], "stale_attempt");
    }
}

pub(super) fn recipe(design: &Value) -> Value {
    let hash = |bytes: &[u8]| -> [u8; 32] { Sha256::digest(bytes).into() };
    json!({
        "source": design, "plate": SECOND, "engine_version": "4.2",
        "settings": serde_json::from_str::<Value>(SETTINGS).unwrap(),
        "settings_sha256": hash(SETTINGS.as_bytes()),
        "target": {"maker":"prusa","model":"Example","nozzle_microns":400},
        "connected_printer": null,
        "input_encoding": "stl", "input_bytes": 7, "input_sha256": hash(PLATE),
        "output_format": "gcode", "output_bytes": 5, "output_sha256": hash(RESULT),
        "estimates": {"print_seconds": 60, "filaments": [
            {"total_milligrams": 150, "support_milligrams": null, "purge_milligrams": null}
        ]}
    })
}

pub(super) async fn prepared_slice(postgres: Option<&test_support::Postgres>) -> (Fixture, Value) {
    let mut engines = Engines::new();
    engines.insert(Server::PrusaSlicer, Arc::new(RecipeTool));
    let f = with_projects(Selection::Sqlite(SLICE_DB.into()), engines, postgres).await;
    let api = &f.api;
    wait_for(api, "installed").await;
    let project = create_project(api).await;
    let files = history(api, project["id"].as_str().unwrap()).await;
    let design = json!({
        "project": project["id"], "file": files["files"][0]["id"], "revision": project["revision_id"]
    });
    submit_recipe(api, json!({"library": design})).await;
    (f, design)
}

pub(super) async fn submit_recipe(api: &Router, source: Value) {
    let digest: [u8; 32] = Sha256::digest(PLATE).into();
    let plan = json!({
        "request": plan(source),
        "plates": [
            {"id": FIRST, "encoding": "stl", "input_bytes": 5, "checksum": <[u8;32]>::from(Sha256::digest(b"other"))},
            {"id": SECOND, "encoding": "stl", "input_bytes": 7, "checksum": digest,
                "settings": serde_json::from_str::<Value>(SETTINGS).unwrap()}
        ]
    })
    .to_string();
    assert_eq!(
        request(
            api,
            form(
                "/api/slicer/jobs",
                &[
                    ("plan", plan.as_bytes(), None),
                    (&FIRST.to_string(), b"other", Some("a.stl")),
                    (&SECOND.to_string(), PLATE, Some("b.stl"))
                ]
            )
        )
        .await
        .0,
        StatusCode::OK
    );
    ready_with(api, SECOND, RESULT).await;
}

async fn add_design_revision(api: &Router, design: &Value) {
    let project = design["project"].as_str().unwrap();
    let edit = form(
        &format!("/api/projects/library/{project}/files"),
        &[
            ("save_id", Uuid::new_v4().to_string().as_bytes(), None),
            (
                "parent_revision_id",
                design["revision"].as_str().unwrap().as_bytes(),
                None,
            ),
            ("file", DESIGN, Some("part.3mf")),
        ],
    );
    let (_, saved) = response(api, edit, StatusCode::CREATED).await;
    assert_eq!(saved["file_id"], design["file"]);
    assert_ne!(saved["revision_id"], design["revision"]);
}

async fn fork_snapshot(api: &Router, project: &str, generation: &Value) -> Value {
    let base = format!("/api/projects/library/{project}");
    let (_, detail) = response(api, get(&base), StatusCode::OK).await;
    let capture = json_request(
        &format!("{base}/snapshots"),
        json!({
            "request_id": Uuid::new_v4(), "generation": generation, "name": "Slice snapshot"
        }),
    );
    let (_, snapshot) = response(api, capture, StatusCode::CREATED).await;
    let snapshot = snapshot["id"].as_str().unwrap();
    let restore = json_request(
        &format!("{base}/snapshots/{snapshot}/restore"),
        json!({
            "request_id": Uuid::new_v4(), "location_revision": detail["location_revision"],
            "title": "Snapshot fork"
        }),
    );
    let (_, copied) = response(api, restore, StatusCode::CREATED).await;
    copied["project_id"].clone()
}

pub(super) async fn expire_job(f: &Fixture) {
    let pool =
        SqlitePool::connect_with(SqliteConnectOptions::new().filename(f.root.join(SLICE_DB)))
            .await
            .unwrap();
    // Make the finished job due. The normal admission sweep does the deletion.
    sqlx::query("update slice_jobs set expires=0 where id=? and expires is not null")
        .bind(JOB)
        .execute(&pool)
        .await
        .unwrap();
    let mut later = plan(json!({"device":Uuid::new_v4()}));
    later["id"] = json!(Uuid::new_v4());
    assert_eq!(request(&f.api, submit(later)).await.0, StatusCode::OK);
    let count: i64 = sqlx::query_scalar("select count(*) from slice_jobs where id=?")
        .bind(JOB)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

pub(super) fn get(path: &str) -> Request {
    send(path).body(Body::empty()).unwrap()
}

pub(super) async fn history(api: &Router, project: &str) -> Value {
    response(
        api,
        get(&format!("/api/projects/library/{project}/files")),
        StatusCode::OK,
    )
    .await
    .1
}

fn check_sliced<'a>(history: &'a Value, revision: &Value) -> &'a Value {
    let file = &history["files"][1];
    assert_eq!(file["kind"], "sliced");
    assert_eq!(file["revisions"].as_array().unwrap().len(), 1);
    let saved = &file["revisions"][0];
    assert_eq!(&saved["id"], revision);
    assert_eq!(saved["parent_revision_id"], Value::Null);
    saved
}

pub(super) async fn read_recipe(api: &Router, project: &str, revision: &Value) -> Value {
    let revision = revision.as_str().unwrap();
    let path = format!("/api/projects/library/{project}/revisions/{revision}/server-slice");
    response(api, get(&path), StatusCode::OK).await.1
}

async fn save(api: &Router, intent: Value, status: StatusCode) -> (StatusCode, Value) {
    let path = format!("/api/slicer/jobs/{JOB}/{SECOND}/save");
    response(api, json_request(&path, intent), status).await
}

pub(super) async fn response(
    api: &Router,
    req: Request,
    expected: StatusCode,
) -> (StatusCode, Value) {
    let (status, bytes) = request(api, req).await;
    assert_eq!(status, expected, "{}", String::from_utf8_lossy(&bytes));
    (status, serde_json::from_slice(&bytes).unwrap())
}
