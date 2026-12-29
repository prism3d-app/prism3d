use super::revisions::{Library, upload, uuid};
use super::{Rustfs, response_json};
use reqwest::{Method, Response};
use serde_json::{Value, json};
use uuid::Uuid;

const DIGEST: &str = "abababababababababababababababababababababababababababababababab";
const SOURCE_NAME: &str = super::FILE_NAME;

struct History {
    library: Library,
    source: Value,
    _storage: Rustfs,
}

impl History {
    async fn start() -> Self {
        let storage = Rustfs::start().await;
        let library = Library::start(&storage).await;
        let files = library.files(library.writer).await;
        let source = json!({
            "project": library.id,
            "file": files["files"][0]["id"],
            "revision": library.imported["revision_id"],
        });
        Self {
            library,
            source,
            _storage: storage,
        }
    }

    fn recipe(&self) -> Value {
        json!({
            "source": self.source,
            "plate": "bfdb2ba0-bce0-47a7-8a32-bc44771c0057",
            "engine_version": "2.9.1",
            "settings": {
                "slicer": "prusa_slicer",
                "profiles": {
                    "printer": "Native 0.4", "process": "Fine", "filaments": ["PLA Blue"],
                    "overrides": {"layer_height": "0.17"}
                },
            },
            "settings_sha256": vec![38; 32],
            "target": {"maker": "prusa", "model": "MK4S", "nozzle_microns": 400},
            "connected_printer": null,
            "input_encoding": "three_mf",
            "input_bytes": 83,
            "input_sha256": vec![171; 32],
            "output_format": "gcode",
            "output_bytes": 5,
            "output_sha256": vec![123; 32],
            "estimates": {
                "print_seconds": 120,
                "filaments": [{"total_milligrams": 150, "support_milligrams": null, "purge_milligrams": null}],
            },
        })
    }

    fn revision(&self) -> Uuid {
        uuid(&self.source["revision"])
    }

    fn path(&self, query: &str) -> String {
        path(self.library.id, self.revision(), query)
    }

    async fn lookup(&self, number: u32, format: &str) -> Value {
        let path = self.path(&query(number, format));
        // Projects is shared: the admitted reader need not be the author.
        response_json(self.library.api.get(&path, Some(Uuid::new_v4())).await, 200).await
    }

    async fn saved(
        &self,
        name: &str,
        parent: Option<Uuid>,
        recipe: Option<Value>,
        seconds: u32,
    ) -> Uuid {
        let receipt = self
            .library
            .save(upload(Uuid::new_v4(), name, b"G1 X1", parent), 201)
            .await;
        let id = uuid(&receipt["revision_id"]);
        self.attach(id, recipe, seconds).await;
        id
    }

    async fn attach(&self, id: Uuid, recipe: Option<Value>, seconds: u32) {
        // Seed both numbered and pre-ordinal records independent of the current
        // slice writer. The timestamp also makes sort order independent of the clock.
        let saved_at = format!("2026-01-01T00:00:{seconds:02}.000000Z")
            .parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap();
        let result = owner_sql!(
            self.library.api.pool(),
            sqlx::query(
                "update project_file_revisions set server_slice = $1, saved_at = $2 where id = $3"
            )
            .bind(recipe.map(sqlx::types::Json))
            .bind(saved_at)
            .bind(id),
            execute
        );
        assert_eq!(result.unwrap(), 1);
    }
}

fn query(number: u32, format: &str) -> String {
    format!("input_sha256={DIGEST}&number={number}&format={format}")
}

fn path(project: Uuid, revision: Uuid, query: &str) -> String {
    format!("/{project}/revisions/{revision}/server-slice-history?{query}")
}

#[tokio::test]
async fn comparison_requires_exact_project_source_revision_file_digest_and_format() {
    let history = History::start().await;
    let library = &history.library;
    let exact = history.recipe();
    let new_revision = library
        .save(
            upload(
                Uuid::new_v4(),
                SOURCE_NAME,
                &super::fixture(),
                Some(history.revision()),
            ),
            201,
        )
        .await;
    for (path, value) in [
        ("/source/file", json!(Uuid::new_v4())),
        ("/source/revision", new_revision["revision_id"].clone()),
        ("/source/project", json!(Uuid::new_v4())),
        ("/source", Value::Null),
        ("/input_sha256", json!(vec![170; 32])),
        ("/output_format", json!("bgcode")),
    ] {
        let mut recipe = exact.clone();
        *recipe.pointer_mut(path).unwrap() = value;
        history.saved("Mismatch.gcode", None, Some(recipe), 2).await;
    }
    history.saved("Device save.gcode", None, None, 3).await;
    let other = response_json(
        library
            .api
            .import(
                library.writer,
                super::form(Uuid::new_v4(), "Other", super::SOURCE, super::fixture()),
            )
            .await,
        201,
    )
    .await;
    let elsewhere = upload(Uuid::new_v4(), "Elsewhere.gcode", b"G1 X1", None);
    let other_project = super::project_id(&other);
    let other_output = send_upload(library, other_project, elsewhere).await;
    history.attach(other_output, Some(exact.clone()), 4).await;
    let wrong_project = path(other_project, history.revision(), &query(2, "gcode"));
    assert_error(
        library.api.get(&wrong_project, Some(library.writer)).await,
        404,
        "not_found",
    )
    .await;

    let good = history
        .saved("Previous.gcode", None, Some(exact.clone()), 1)
        .await;
    assert_eq!(
        history.lookup(2, "gcode").await,
        json!({"previous": [{
            "revision_id": good, "file_name": "Previous.gcode", "revision": 1, "recipe": exact,
        }]}),
    );
    assert_eq!(
        history.lookup(2, "sliced_three_mf").await,
        json!({"previous": []})
    );
    let previous_bgcode = &history.lookup(2, "bgcode").await["previous"];
    assert_eq!(previous_bgcode.as_array().unwrap().len(), 1);
    assert_eq!(previous_bgcode[0]["recipe"]["output_format"], "bgcode");
}

async fn send_upload(library: &Library, project: Uuid, form: reqwest::multipart::Form) -> Uuid {
    let response = library
        .post(project, form)
        .header("X-Prism3D-Profile", library.writer.to_string())
        .header("X-Prism3D-Role", "user")
        .header("X-Prism3D-Upload", "1")
        .send()
        .await
        .unwrap();
    uuid(&response_json(response, 201).await["revision_id"])
}

#[tokio::test]
async fn numbered_slices_match_only_the_requested_ordinal_and_legacy_names_do_not_decide() {
    let history = History::start().await;
    let mut numbered = history.recipe();
    numbered["number"] = json!(2);
    let exact = history
        .saved("Claimed plate 1.gcode", None, Some(numbered), 1)
        .await;
    let legacy = history
        .saved("Claimed plate 7.gcode", None, Some(history.recipe()), 2)
        .await;
    let mut no_ordinal = history.recipe();
    no_ordinal["number"] = Value::Null;
    let null_ordinal = history
        .saved("Unnumbered.gcode", None, Some(no_ordinal), 3)
        .await;
    let mut wrong = history.recipe();
    wrong["number"] = json!(7);
    let seven = history.saved("Wrong.gcode", None, Some(wrong), 4).await;
    let mut string = history.recipe();
    string["number"] = json!("2");
    history
        .saved("String ordinal.gcode", None, Some(string), 5)
        .await;
    let mut fraction = history.recipe();
    fraction["number"] = json!(2.0);
    history
        .saved("Fractional ordinal.gcode", None, Some(fraction), 6)
        .await;

    assert_eq!(
        revision_ids(&history.lookup(2, "gcode").await),
        [null_ordinal, legacy, exact]
    );
    assert_eq!(
        revision_ids(&history.lookup(7, "gcode").await),
        [seven, null_ordinal, legacy]
    );
}

#[tokio::test]
async fn comparison_uses_one_eligible_tip_per_file_then_limits_to_the_twelve_newest() {
    let history = History::start().await;
    let root = history
        .saved("Original.gcode", None, Some(history.recipe()), 16)
        .await;
    history
        .saved("First branch.gcode", Some(root), Some(history.recipe()), 17)
        .await;
    let tip = history
        .saved("Later branch.gcode", Some(root), Some(history.recipe()), 18)
        .await;
    let superseded = history
        .saved("Superseded.gcode", None, Some(history.recipe()), 19)
        .await;
    history
        .saved("Replaced.gcode", Some(superseded), None, 20)
        .await;

    let mut singles = Vec::new();
    for seconds in 0..14 {
        singles.push(
            history
                .saved(
                    "Separate result.gcode",
                    None,
                    Some(history.recipe()),
                    seconds,
                )
                .await,
        );
    }
    let reply = history.lookup(2, "gcode").await;
    let expected = std::iter::once(tip)
        .chain(singles[3..].iter().rev().copied())
        .collect::<Vec<_>>();
    assert_eq!(revision_ids(&reply), expected);
    assert_eq!(
        reply["previous"][0],
        json!({
            "revision_id": tip, "file_name": "Later branch.gcode", "revision": 3,
            "recipe": history.recipe(),
        }),
    );
}

fn revision_ids(reply: &Value) -> Vec<Uuid> {
    reply["previous"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| uuid(&item["revision_id"]))
        .collect()
}

#[tokio::test]
async fn comparison_distinguishes_missing_sources_and_unsigned_or_write_requests() {
    let history = History::start().await;
    let api = &history.library.api;
    let query = query(2, "gcode");
    let valid = history.path(&query);
    assert_error(api.get(&valid, None).await, 401, "sign_in_required").await;
    for (project, revision) in [
        (Uuid::new_v4(), history.revision()),
        (history.library.id, Uuid::new_v4()),
    ] {
        let missing = path(project, revision, &query);
        let response = api.get(&missing, Some(history.library.writer)).await;
        assert_error(response, 404, "not_found").await;
    }
    let write = api
        .client
        .request(Method::POST, format!("{}{valid}", api.endpoint))
        .header("X-Prism3D-Profile", history.library.writer.to_string())
        .header("X-Prism3D-Role", "admin")
        .send()
        .await
        .unwrap();
    assert_error(write, 405, "method_not_allowed").await;
    assert_eq!(history.lookup(2, "gcode").await, json!({"previous": []}));
}

#[tokio::test]
async fn comparison_refuses_incomplete_or_invalid_plate_identity() {
    let history = History::start().await;
    let api = &history.library.api;
    for invalid in [
        query(0, "gcode"),
        query(2, "stl"),
        query(2, "gcode").replace(DIGEST, &DIGEST.to_uppercase()),
        query(2, "gcode").replace(DIGEST, &DIGEST[..63]),
        query(2, "gcode").replace(DIGEST, &"xx".repeat(32)),
        format!("input_sha256={DIGEST}&number=-1&format=gcode"),
        format!("input_sha256={DIGEST}&number=1.5&format=gcode"),
        format!("input_sha256={DIGEST}&number=4294967296&format=gcode"),
        format!("input_sha256={DIGEST}&format=gcode"),
        format!("{}&number=3", query(2, "gcode")),
    ] {
        let response = api
            .get(&history.path(&invalid), Some(history.library.writer))
            .await;
        assert_error(response, 422, "invalid_input").await;
    }
}

async fn assert_error(response: Response, status: u16, code: &str) {
    assert_eq!(response_json(response, status).await["code"], code);
}
