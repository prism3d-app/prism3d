use chrono::{DateTime, FixedOffset, SecondsFormat};
use project_service::Engine;
use reqwest::{Method, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::{Uuid, uuid};

use super::{Api, Config, project_id, response_json, revisions, settings, start};

const AUTHOR: Uuid = uuid!("404d81db-5d3b-4d12-a6d8-ea4e43117c08");
const COLLEAGUE: Uuid = uuid!("480e1c38-fced-460d-9deb-40b07100f93b");
const BODY_LIMIT: usize = 32 * 1024;

struct Project {
    api: Api,
    location: Uuid,
    id: Uuid,
    _root: tempfile::TempDir,
}

impl Project {
    async fn start() -> Self {
        // A file-less Idea needs an available destination, not an object server.
        let root = tokio::task::spawn_blocking(tempfile::tempdir)
            .await
            .unwrap()
            .unwrap();
        let path = tokio::fs::canonicalize(root.path()).await.unwrap();
        let roots = json!({"notes": path}).to_string();
        let config =
            Config::from_lookup(|key| (key == "PROJECT_STORAGE_ROOTS").then(|| roots.clone()))
                .unwrap();
        let api = Api::start(config).await;
        let settings = settings::read(&api, AUTHOR).await;
        let saved = settings::save(
            &api,
            Some(AUTHOR),
            json!({
                "action": "add_filesystem", "name": "Notes Library", "root": "notes",
                "revision": settings["revision"],
            }),
            200,
        )
        .await;
        let location = revisions::uuid(&saved["locations"][0]["id"]);
        let id = start_project(&api, location).await;
        Self {
            api,
            location,
            id,
            _root: root,
        }
    }

    fn notes_path(&self) -> String {
        format!("/{}/notes", self.id)
    }

    async fn list(&self, profile: Uuid) -> Vec<Note> {
        let body = response_json(self.api.get(&self.notes_path(), Some(profile)).await, 200).await;
        let notes = body["notes"]
            .as_array()
            .expect("expected a JSON notes array");
        assert_eq!(body, json!({"notes": notes}));
        notes.iter().map(decode_note).collect()
    }

    async fn create(&self, profile: Uuid, text: &str) -> Note {
        note_response(
            request(&self.api, Method::POST, &self.notes_path(), Some(profile))
                .json(&json!({"text": text})),
            201,
        )
        .await
    }

    async fn set_visibility(&self, note: &Note, visibility: Visibility) -> Note {
        let path = format!("{}/{}", self.notes_path(), note.id);
        let changed = note_response(
            request(&self.api, Method::PATCH, &path, Some(AUTHOR))
                .json(&json!({"visibility": visibility})),
            200,
        )
        .await;
        assert_eq!(
            changed,
            Note {
                visibility,
                ..note.clone()
            }
        );
        changed
    }
}

async fn start_project(api: &Api, location: Uuid) -> Uuid {
    revisions::uuid(&start::start(api, AUTHOR, &start::idea(location), 201).await["project_id"])
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Visibility {
    Personal,
    Workspace,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Note {
    id: Uuid,
    text: String,
    visibility: Visibility,
    is_author: bool,
    created_at: DateTime<FixedOffset>,
}

impl Note {
    fn assert_personal(&self, text: &str) {
        assert_eq!(self.text, text);
        assert_eq!(self.visibility, Visibility::Personal);
        assert!(self.is_author);
    }
}

fn decode_note(value: &Value) -> Note {
    assert!(value.is_object(), "{value}");
    let note = Note::deserialize(value).unwrap();
    assert_eq!(note.created_at.offset().local_minus_utc(), 0);
    note
}

fn request(api: &Api, method: Method, path: &str, profile: Option<Uuid>) -> RequestBuilder {
    let request = api
        .client
        .request(method, format!("{}{path}", api.endpoint));
    match profile {
        Some(profile) => request
            .header("X-Prism3D-Profile", profile.to_string())
            .header("X-Prism3D-Role", "user"),
        None => request,
    }
}

async fn note_response(request: RequestBuilder, status: u16) -> Note {
    decode_note(&response_json(request.send().await.unwrap(), status).await)
}

async fn refused(request: RequestBuilder, status: u16, code: &str) -> Value {
    let body = response_json(request.send().await.unwrap(), status).await;
    assert_eq!(body["code"], code);
    body
}

#[tokio::test]
async fn authors_share_only_the_selected_note_and_can_make_it_personal_again() {
    let project = Project::start().await;
    let personal = project.create(AUTHOR, " \t Try a wider foot \n").await;
    personal.assert_personal("Try a wider foot");
    assert_eq!(project.list(AUTHOR).await, std::slice::from_ref(&personal));
    assert_eq!(project.list(COLLEAGUE).await, []);

    let keep = project.create(AUTHOR, "Record my prototype cost").await;
    keep.assert_personal("Record my prototype cost");
    let shared = project
        .set_visibility(&personal, Visibility::Workspace)
        .await;
    let colleague_view = Note {
        is_author: false,
        ..shared.clone()
    };
    assert_eq!(
        project.list(COLLEAGUE).await,
        std::slice::from_ref(&colleague_view)
    );

    let later = project.create(AUTHOR, "Keep a smaller prototype").await;
    later.assert_personal("Keep a smaller prototype");
    assert_ne!(later.id, personal.id);
    assert_eq!(project.list(COLLEAGUE).await, [colleague_view]);

    assert_eq!(
        project.set_visibility(&shared, Visibility::Personal).await,
        personal
    );
    assert_eq!(project.list(COLLEAGUE).await, []);
    // All notes still belong to the author; the ordering contract has its own fixture.
    let mut actual = project.list(AUTHOR).await;
    let mut expected = [personal, keep, later];
    actual.sort_unstable_by_key(|note| note.id);
    expected.sort_unstable_by_key(|note| note.id);
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn notes_list_oldest_first_with_id_breaking_timestamp_ties() {
    let project = Project::start().await;
    let expected = [
        (3, "2025-01-01T00:00:00.012345Z", "First"),
        (4, "2025-01-01T00:00:00.012345Z", "Second"),
        (1, "2025-01-02T00:00:00.012345Z", "Third"),
    ]
    .map(|(id, date, text)| Note {
        id: Uuid::from_u128(id),
        created_at: DateTime::parse_from_rfc3339(date).unwrap(),
        text: text.to_owned(),
        visibility: Visibility::Personal,
        is_author: true,
    });
    // A chosen insertion order and identical instants make the tie deterministic.
    let db = project.api.pool();
    for note in expected.iter().rev() {
        owner_sql!(db, |pool| {
            let insert = sqlx::query(
                "insert into project_notes (id, project_id, author_profile_id, text, visibility, created_at)
                 values ($1, $2, $3, $4, 'personal', $5)"
            )
            .bind(note.id)
            .bind(project.id)
            .bind(AUTHOR)
            .bind(&note.text);
            let insert = match db.engine() {
                Engine::Postgres => insert.bind(note.created_at.to_utc()),
                Engine::Sqlite => insert.bind(note.created_at.to_rfc3339_opts(SecondsFormat::Micros, true)),
            };
            insert.execute(pool).await.map(|result| result.rows_affected())
        })
        .unwrap();
    }
    assert_eq!(project.list(AUTHOR).await, expected);
}

#[tokio::test]
async fn a_shared_note_and_note_mutations_still_require_sign_in() {
    let project = Project::start().await;
    let note = project.create(AUTHOR, "Shared workshop plan").await;
    let shared = project.set_visibility(&note, Visibility::Workspace).await;
    let path = project.notes_path();
    let edit = format!("{path}/{}", note.id);
    let api = &project.api;
    refused(
        request(api, Method::GET, &path, None),
        401,
        "sign_in_required",
    )
    .await;
    refused(
        request(api, Method::POST, &path, None).json(&json!({"text": "Guest note"})),
        401,
        "sign_in_required",
    )
    .await;
    refused(
        request(api, Method::PATCH, &edit, None).json(&json!({"visibility": "personal"})),
        401,
        "sign_in_required",
    )
    .await;
    assert_eq!(project.list(AUTHOR).await, [shared]);
}

#[tokio::test]
async fn note_changes_hide_wrong_authors_and_project_pairings_like_missing_notes() {
    let project = Project::start().await;
    let api = &project.api;
    let other_project = start_project(api, project.location).await;
    let note = project.create(AUTHOR, "Workshop dimensions").await;
    let path = project.notes_path();
    let edit = format!("{path}/{}", note.id);
    let patch = |path: &str, profile, visibility| {
        request(api, Method::PATCH, path, Some(profile)).json(&json!({"visibility": visibility}))
    };
    let missing_note = format!("{path}/{}", Uuid::nil());
    let missing = refused(patch(&missing_note, AUTHOR, "personal"), 404, "not_found").await;
    let forbidden = refused(patch(&edit, COLLEAGUE, "workspace"), 404, "not_found").await;
    assert_eq!(forbidden, missing, "another author's personal note");
    assert_eq!(project.list(COLLEAGUE).await, []);

    let shared = project.set_visibility(&note, Visibility::Workspace).await;
    for (target, profile) in [
        (edit, COLLEAGUE),
        (format!("/{other_project}/notes/{}", note.id), AUTHOR),
        (format!("/{}/notes/{}", Uuid::nil(), note.id), AUTHOR),
        (format!("{path}/not-a-uuid"), AUTHOR),
        (format!("/not-a-uuid/notes/{}", note.id), AUTHOR),
    ] {
        // None of these refusals should distinguish the note from an absent record.
        assert_eq!(
            refused(patch(&target, profile, "personal"), 404, "not_found").await,
            missing,
            "{target}"
        );
    }
    assert_eq!(project.list(AUTHOR).await, [shared]);
    assert_eq!(
        response_json(
            api.get(&format!("/{other_project}/notes"), Some(AUTHOR))
                .await,
            200
        )
        .await,
        json!({"notes": []})
    );
}

#[tokio::test]
async fn listing_or_creating_notes_requires_an_existing_project_id() {
    let api = Api::start(Config::default()).await;
    let absent = format!("/{}/notes", Uuid::nil());
    let missing = refused(
        request(&api, Method::GET, &absent, Some(AUTHOR)),
        404,
        "not_found",
    )
    .await;
    let malformed = "/not-a-uuid/notes";
    assert_eq!(
        refused(
            request(&api, Method::GET, malformed, Some(AUTHOR)),
            404,
            "not_found"
        )
        .await,
        missing
    );
    for path in [absent.as_str(), malformed] {
        assert_eq!(
            refused(
                request(&api, Method::POST, path, Some(AUTHOR))
                    .json(&json!({"text": "No project"})),
                404,
                "not_found",
            )
            .await,
            missing
        );
    }
}

#[tokio::test]
async fn new_notes_accept_only_text_and_limit_trimmed_text_by_utf8_bytes() {
    let project = Project::start().await;
    let path = project.notes_path();
    let post = || request(&project.api, Method::POST, &path, Some(COLLEAGUE));
    for body in [
        json!({"text": "Spoofed", "author_profile_id": AUTHOR}),
        json!({"text": "Already shared", "visibility": "workspace"}),
        json!({"text": 42}),
        json!(["No field name"]),
        json!({}),
    ] {
        refused(post().json(&body), 400, "invalid_request").await;
    }
    for body in ["{", r#"{"text":"First","text":"Second"}"#] {
        refused(
            post().header("content-type", "application/json").body(body),
            400,
            "invalid_request",
        )
        .await;
    }
    refused(
        post().body(r#"{"text":"No JSON media type"}"#),
        415,
        "unsupported_media_type",
    )
    .await;

    let max = "é".repeat(2000);
    for text in [
        " \t\n ".to_owned(),
        "part\0number".to_owned(),
        format!("{max}a"),
    ] {
        refused(post().json(&json!({"text": text})), 422, "invalid_input").await;
    }
    assert_eq!(project.list(COLLEAGUE).await, []);

    let accepted = project.create(COLLEAGUE, &format!(" {max} ")).await;
    accepted.assert_personal(&max);
    assert_eq!(project.list(COLLEAGUE).await, [accepted]);
    assert_eq!(project.list(AUTHOR).await, []);
}

#[tokio::test]
async fn visibility_patches_reject_invalid_json_without_changing_the_note() {
    let project = Project::start().await;
    let note = project.create(AUTHOR, "Keep this exact text").await;
    let path = format!("{}/{}", project.notes_path(), note.id);
    let patch = || request(&project.api, Method::PATCH, &path, Some(AUTHOR));
    for body in [
        json!({"visibility": "workspace", "text": "Unrequested rewrite"}),
        json!({"visibility": "workspace", "author_profile_id": COLLEAGUE}),
        json!({"visibility": "public"}),
        json!({"visibility": null}),
        json!(["workspace"]),
        json!({}),
    ] {
        refused(patch().json(&body), 400, "invalid_request").await;
    }
    refused(
        patch().header("content-type", "application/json").body("{"),
        400,
        "invalid_request",
    )
    .await;
    assert_eq!(project.list(AUTHOR).await, [note]);
    assert_eq!(project.list(COLLEAGUE).await, []);
}

#[tokio::test]
async fn oversized_note_requests_are_refused_even_when_their_fields_are_valid() {
    let project = Project::start().await;
    let path = project.notes_path();
    // JSON whitespace changes the request size without changing the field values.
    let padded = |request: RequestBuilder, json: &str, size| {
        request
            .header("content-type", "application/json")
            .body(format!("{json:>size$}"))
    };
    let post = || request(&project.api, Method::POST, &path, Some(AUTHOR));
    let text = r#"{"text":"A short note"}"#;
    refused(
        padded(post(), text, BODY_LIMIT + 1),
        413,
        "payload_too_large",
    )
    .await;
    assert_eq!(project.list(AUTHOR).await, []);
    let note = note_response(padded(post(), text, BODY_LIMIT), 201).await;
    note.assert_personal("A short note");

    let edit = format!("{path}/{}", note.id);
    let patch = || request(&project.api, Method::PATCH, &edit, Some(AUTHOR));
    let visibility = r#"{"visibility":"workspace"}"#;
    refused(
        padded(patch(), visibility, BODY_LIMIT + 1),
        413,
        "payload_too_large",
    )
    .await;
    assert_eq!(project.list(AUTHOR).await, std::slice::from_ref(&note));
    assert_eq!(
        note_response(padded(patch(), visibility, BODY_LIMIT), 200).await,
        Note {
            visibility: Visibility::Workspace,
            ..note
        }
    );
}

#[tokio::test]
async fn notes_do_not_appear_in_library_detail_or_list_responses() {
    let project = Project::start().await;
    let before = [
        project_views(&project, AUTHOR).await,
        project_views(&project, COLLEAGUE).await,
    ];
    let keep = project.create(AUTHOR, "Personal test result").await;
    let share = project.create(AUTHOR, "Workspace test result").await;
    assert_ne!(keep.id, share.id);
    project.set_visibility(&share, Visibility::Workspace).await;
    for (profile, before) in [AUTHOR, COLLEAGUE].into_iter().zip(before) {
        assert_eq!(project_views(&project, profile).await, before);
    }
}

async fn project_views(project: &Project, profile: Uuid) -> [Value; 2] {
    let api = &project.api;
    let detail = response_json(
        api.get(&format!("/{}", project.id), Some(profile)).await,
        200,
    )
    .await;
    assert_eq!(project_id(&detail), project.id);
    let list = response_json(api.get("", Some(profile)).await, 200).await;
    assert_eq!(
        list,
        json!({"storage_configured": true, "projects": [detail]})
    );
    [detail, list]
}
