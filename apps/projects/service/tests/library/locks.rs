use super::revisions::{Library, upload, uuid};
use super::working::ready_directory;
use super::*;
use reqwest::Method;

const FIRST: &[u8] = b"first";
const TAKEN: &str = "Someone else is editing this file. Try again when they have finished.";

/// A project with one saved design in it, and the path of that design's lock.
struct Design {
    case: Library,
    file: Uuid,
    revision: Uuid,
}

impl Design {
    async fn start(storage: &Rustfs) -> Self {
        let case = Library::start(storage).await;
        let saved = case
            .save(upload(Uuid::new_v4(), "part.step", FIRST, None), 201)
            .await;
        Self {
            file: uuid(&saved["file_id"]),
            revision: uuid(&saved["revision_id"]),
            case,
        }
    }

    async fn ask(&self, method: Method, profile: Uuid, session: Option<Uuid>) -> Response {
        let session = session.map(|id| format!("/{id}")).unwrap_or_default();
        let path = format!("files/{}/lock{session}", self.file);
        self.case
            .api
            .project_request(method, self.case.id, &path)
            .header("X-Prism3D-Profile", profile.to_string())
            .header("X-Prism3D-Role", "user")
            .send()
            .await
            .unwrap()
    }

    async fn hold(&self, profile: Uuid, session: Uuid, status: u16) -> Value {
        response_json(self.ask(Method::PUT, profile, Some(session)).await, status).await
    }

    async fn release(&self, profile: Uuid, session: Uuid) {
        let response = self.ask(Method::DELETE, profile, Some(session)).await;
        assert_eq!(response.status(), 204);
    }

    async fn holder(&self) -> Value {
        let anyone = Uuid::new_v4();
        let shown = response_json(self.ask(Method::GET, anyone, None).await, 200).await;
        shown["holder"].clone()
    }

    /// Nobody has touched the design for longer than the lock lasts.
    async fn go_idle(&self) {
        let past = chrono::Utc::now() - chrono::TimeDelta::seconds(1);
        let changed = owner_sql!(
            self.case.api.pool(),
            sqlx::query("update project_file_locks set expires_at = $1 where file_id = $2")
                .bind(past)
                .bind(self.file),
            execute
        )
        .unwrap();
        assert_eq!(changed, 1);
    }

    fn change(&self, session: Option<Uuid>) -> Form {
        let form = upload(Uuid::new_v4(), "part.step", b"second", Some(self.revision));
        match session {
            Some(id) => form.text("lock_session_id", id.to_string()),
            None => form,
        }
    }

    async fn save_as(&self, profile: Uuid, form: Form, status: u16) -> Value {
        let response = self
            .case
            .post(self.case.id, form)
            .header("X-Prism3D-Profile", profile.to_string())
            .header("X-Prism3D-Role", "user")
            .header("X-Prism3D-Upload", "1")
            .send()
            .await
            .unwrap();
        response_json(response, status).await
    }
}

fn minutes_left(holder: &Value) -> i64 {
    let ends = chrono::DateTime::parse_from_rfc3339(holder["expires_at"].as_str().unwrap());
    (ends.unwrap().to_utc() - chrono::Utc::now()).num_minutes()
}

#[tokio::test]
async fn one_session_holds_a_file_and_the_next_learns_who_has_it() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let (ada, grace) = (design.case.writer, Uuid::new_v4());
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    assert_eq!(design.holder().await, Value::Null);

    let held = design.hold(ada, first, 200).await;
    assert_eq!(held["holder"]["held_by"], ada.to_string());
    assert!((28..=30).contains(&minutes_left(&held["holder"])), "{held}");
    // Anyone else sees who has it, but not the session that proves it.
    assert_eq!(design.holder().await, held["holder"]);
    assert_eq!(held["holder"].as_object().unwrap().len(), 2);

    // Another tab of the same person is another session.
    for profile in [grace, ada] {
        let refused = design.hold(profile, second, 409).await;
        assert_eq!(refused["error"], TAKEN);
        assert_eq!(refused["held_by"], ada.to_string());
        assert_eq!(refused["expires_at"], held["holder"]["expires_at"]);
        assert_eq!(refused.as_object().unwrap().len(), 3);
    }
    // Knowing a session is not enough to use it or end it.
    design.hold(grace, first, 409).await;
    design.release(grace, first).await;
    design.release(ada, second).await;
    assert_eq!(design.holder().await, held["holder"]);

    design.release(ada, first).await;
    design.release(ada, first).await;
    assert_eq!(design.holder().await, Value::Null);
    let next = design.hold(grace, second, 200).await;
    assert_eq!(next["holder"]["held_by"], grace.to_string());
}

#[tokio::test]
async fn simultaneous_sessions_leave_one_holder() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let people: Vec<Uuid> = (0..4).map(|_| Uuid::new_v4()).collect();
    let answers = futures_util::future::join_all(
        people
            .iter()
            .map(|person| design.ask(Method::PUT, *person, Some(Uuid::new_v4()))),
    )
    .await;
    let winners: Vec<_> = people
        .iter()
        .zip(&answers)
        .filter(|(_, answer)| answer.status() == 200)
        .map(|(person, _)| person.to_string())
        .collect();
    assert_eq!(winners.len(), 1);
    assert_eq!(design.holder().await["held_by"], winners[0]);
    assert_eq!(
        answers
            .iter()
            .filter(|answer| answer.status() == 409)
            .count(),
        3
    );
}

#[tokio::test]
async fn activity_keeps_the_lock_and_idling_gives_it_up() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let (ada, grace) = (design.case.writer, Uuid::new_v4());
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    let taken = design.hold(ada, first, 200).await;
    let renewed = design.hold(ada, first, 200).await;
    assert!(
        renewed["holder"]["expires_at"].as_str() > taken["holder"]["expires_at"].as_str(),
        "{renewed}"
    );

    design.go_idle().await;
    assert_eq!(design.holder().await, Value::Null);
    let next = design.hold(grace, second, 200).await;
    assert_eq!(next["holder"]["held_by"], grace.to_string());
    let refused = design.hold(ada, first, 409).await;
    assert_eq!(refused["held_by"], grace.to_string());
}

#[tokio::test]
async fn a_held_file_accepts_revisions_only_from_its_session() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let (ada, grace) = (design.case.writer, Uuid::new_v4());
    let session = Uuid::new_v4();
    design.hold(ada, session, 200).await;

    for (profile, claimed) in [
        (grace, None),
        (grace, Some(session)),
        (ada, None),
        (ada, Some(Uuid::new_v4())),
    ] {
        let refused = design.save_as(profile, design.change(claimed), 409).await;
        assert_eq!(refused["error"], TAKEN);
    }
    let group = json!({
        "import_id": Uuid::new_v4(), "storage_basis":"own_design",
        "location_id":design.case.imported["location_id"],
        "destination":{
            "type":"existing", "project_id":design.case.id,
            "generation":design.case.files(ada).await["generation"],
            "location_revision":design.case.imported["location_revision"]
        },
        "entries":[{
            "id":Uuid::new_v4(),
            "target":{"type":"revision", "parent_revision_id":design.revision}
        }]
    });
    let entry = group["entries"][0]["id"].as_str().unwrap().to_owned();
    let form = Form::new().text("plan", group.to_string()).part(
        entry,
        Part::bytes(b"grouped".to_vec()).file_name("part.step"),
    );
    let refused = grouped::send(&design.case.api, grace, form).await;
    assert_eq!(response_json(refused, 409).await["error"], TAKEN);

    // A separate file is not held, and the session's own save is kept.
    let other = upload(Uuid::new_v4(), "other.step", b"other", None);
    design.save_as(grace, other, 201).await;
    let saved = design.save_as(ada, design.change(Some(session)), 201).await;
    assert_eq!(uuid(&saved["file_id"]), design.file);
    let listing = design.case.files(grace).await;
    let file = revisions::file(&listing, &saved["file_id"]);
    let kept: Vec<_> = file["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|revision| revision["id"].clone())
        .collect();
    assert_eq!(kept, [json!(design.revision), saved["revision_id"].clone()]);
}

#[tokio::test]
async fn a_late_save_starts_a_branch_and_a_repeated_one_is_answered_again() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let (ada, grace) = (design.case.writer, Uuid::new_v4());
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    design.hold(ada, first, 200).await;
    design.go_idle().await;
    design.hold(grace, second, 200).await;
    let save_id = Uuid::new_v4();
    let send = || {
        upload(save_id, "part.step", b"grace", Some(design.revision))
            .text("lock_session_id", second.to_string())
    };
    let saved = design.save_as(grace, send(), 201).await;
    design.save_as(ada, design.change(Some(first)), 409).await;
    design.release(grace, second).await;

    // Ada's session no longer has the lock, but nobody else does either.
    let late = design.save_as(ada, design.change(Some(first)), 201).await;
    design.hold(ada, first, 200).await;
    // The answer to a save that already happened doesn't depend on the lock.
    assert_eq!(design.save_as(grace, send(), 200).await, saved);
    let listing = design.case.files(ada).await;
    let file = revisions::file(&listing, &late["file_id"]);
    let parents: Vec<_> = file["revisions"].as_array().unwrap()[1..]
        .iter()
        .map(|revision| uuid(&revision["parent_revision_id"]))
        .collect();
    assert_eq!(parents, [design.revision, design.revision]);
}

#[tokio::test]
async fn a_desktop_program_can_change_a_held_file() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let info = working::status(&design.case.api, design.case.id, design.case.writer).await;
    let directory = ready_directory(&info, &design.case.imported["location_id"]);
    let published = working::manifest(&storage, directory).await;
    let path = revisions::file(&published, &json!(design.file))["path"]
        .as_str()
        .unwrap()
        .to_owned();
    design.hold(design.case.writer, Uuid::new_v4(), 200).await;
    let key = format!("{directory}/{path}");
    overwrite_blob(&storage, &key, ByteStream::from_static(b"desktop")).await;
    let scan = design.case.settled_scan().await;
    let saved = design
        .case
        .apply(&external::approval(&scan, "modified", &path))
        .await;
    assert_eq!(uuid(&saved["file_id"]), design.file);
}

#[tokio::test]
async fn locks_need_a_profile_and_a_file_in_this_project() {
    let storage = Rustfs::start().await;
    let design = Design::start(&storage).await;
    let writer = design.case.writer;
    let api = &design.case.api;
    let session = Uuid::new_v4();
    let real = format!("files/{}/lock", design.file);
    let missing = format!("files/{}/lock", Uuid::new_v4());
    let malformed = "files/part/lock".to_owned();
    for (method, end) in [
        (Method::GET, String::new()),
        (Method::PUT, format!("/{session}")),
        (Method::DELETE, format!("/{session}")),
    ] {
        let anonymous = api
            .project_request(method.clone(), design.case.id, &format!("{real}{end}"))
            .send()
            .await
            .unwrap();
        response_json(anonymous, 401).await;
        for (project, path) in [
            (design.case.id, &missing),
            (design.case.id, &malformed),
            (Uuid::new_v4(), &real),
        ] {
            let answer = api
                .project_request(method.clone(), project, &format!("{path}{end}"))
                .header("X-Prism3D-Profile", writer.to_string())
                .header("X-Prism3D-Role", "user")
                .send()
                .await
                .unwrap();
            response_json(answer, 404).await;
        }
    }
    let unreadable = design.change(None).text("lock_session_id", "not a session");
    design.save_as(writer, unreadable, 422).await;
}
