use super::revisions::{Library, upload, uuid};
use super::*;
use reqwest::Method;

fn design(title: &str, target: &Value) -> Value {
    json!({
        "request_id": Uuid::new_v4(), "details": {"title": title, "notes": "My notes"},
        "target": target
    })
}

fn item(receipt: &Value, title: &str, status: &str, target: &Value) -> Value {
    json!({
        "id": uuid(&receipt["id"]), "status": status, "target": target,
        "details": {
            "title": title, "notes": "My notes", "source_url": null, "priority": "normal",
            "stage": "idea", "printer_type": null, "material": null
        }
    })
}

#[tokio::test]
async fn shared_projects_have_private_experiments_that_resume_the_chosen_revision() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let api = &case.api;
    let peer = Uuid::new_v4();
    assert_eq!(api.queue(case.writer).await["items"], json!([]));
    let saved = case
        .save(upload(Uuid::new_v4(), "fit.step", b"v1", None), 201)
        .await;
    assert_eq!(api.queue(case.writer).await["items"], json!([]));

    let project = json!({"project_id": case.id});
    let writer = api
        .create_design(case.writer, &design("Writer", &project), 201)
        .await;
    assert_eq!(api.queue(peer).await["items"], json!([]));
    let revision = uuid(&saved["revision_id"]);
    let target = json!({"project_id": case.id, "revision_id": revision});
    let first = design("Tall", &target);
    let tall = api.create_design(peer, &first, 201).await;
    assert_eq!(api.create_design(peer, &first, 200).await, tall);
    let wide = api.create_design(peer, &design("Wide", &target), 201).await;
    assert_ne!(tall, wide);

    let remove = json!({"action": "remove", "id": tall["id"]});
    api.change_design(case.writer, remove, 404).await;
    let aside = json!({"action": "set_aside", "id": tall["id"]});
    api.change_design(peer, aside, 200).await;
    let edit = upload(Uuid::new_v4(), "fit.step", b"v2", Some(revision));
    let next = case.save(edit, 201).await;
    assert_ne!(next["revision_id"], saved["revision_id"]);
    let resume = json!({"action": "resume", "id": tall["id"]});
    api.change_design(peer, resume, 200).await;

    let mine = api.queue(peer).await;
    let items = mine["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    for (receipt, title) in [(tall, "Tall"), (wide, "Wide")] {
        let expected = item(&receipt, title, "active", &target);
        assert!(items.contains(&expected), "missing {expected} in {mine}");
    }
    assert_eq!(
        api.queue(case.writer).await["items"],
        json!([item(&writer, "Writer", "active", &project)])
    );
}

async fn snapshot(case: &Library, history: &Value) -> Uuid {
    let body = json!({
        "request_id": Uuid::new_v4(), "generation": history["generation"],
        "name": "First release", "release": true
    });
    let request = case.json_request(case.writer, Method::POST, "snapshots", body);
    uuid(&response_json(request.send().await.unwrap(), 201).await["id"])
}

#[tokio::test]
async fn linking_unlinking_and_removing_an_idea_leave_library_intact() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let api = &case.api;
    let peer = Uuid::new_v4();
    let history = case.files(case.writer).await;
    let model = uuid(&history["models"][0]["id"]);
    let snapshot = snapshot(&case, &history).await;
    let path = format!("/{}/snapshots/{snapshot}", case.id);
    let before = response_json(api.get(&path, Some(peer)).await, 200).await;
    let idea =
        json!({"request_id": Uuid::new_v4(), "details": {"title":"Fit", "notes":"My notes"}});
    let added = api.create_design(peer, &idea, 201).await;
    for target in [
        json!({"project_id": case.id, "model_id": model}),
        Value::Null,
        json!({"project_id": case.id, "snapshot_id": snapshot}),
    ] {
        let link = json!({"action": "link", "id": added["id"], "target": target});
        let receipt = api.change_design(peer, link, 200).await;
        assert_eq!(
            api.queue(peer).await,
            json!({
                "scope": peer,
                "revision": uuid(&receipt["revision"]),
                "items": [item(&added, "Fit", "active", &target)]
            })
        );
    }
    let remove = json!({"action": "remove", "id": added["id"]});
    api.change_design(peer, remove, 200).await;
    assert_eq!(api.queue(peer).await["items"], json!([]));
    assert_eq!(case.files(peer).await, history);
    assert_eq!(
        response_json(api.get(&path, Some(peer)).await, 200).await,
        before
    );
    originals::assert_bytes(api, peer, &case.imported, &fixture()).await;
}

#[tokio::test]
async fn adding_and_relinking_require_an_existing_project_and_matching_target() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let api = &case.api;
    let writer = case.writer;
    let history = case.files(writer).await;
    let model = uuid(&history["models"][0]["id"]);
    let revision = uuid(&case.imported["revision_id"]);
    let snapshot = snapshot(&case, &history).await;
    let import = form(Uuid::new_v4(), "Other", SOURCE, fixture());
    let other = project_id(&response_json(api.import(Uuid::new_v4(), import).await, 201).await);
    let project = json!({"project_id": case.id});
    let added = api
        .create_design(writer, &design("Mine", &project), 201)
        .await;
    let before = api.queue(writer).await;
    let reject = async |target: Value, status| {
        api.create_design(writer, &design("Wrong", &target), status)
            .await;
        let link = json!({"action": "link", "id": added["id"], "target": target});
        api.change_design(writer, link, status).await;
    };
    reject(json!({"project_id": Uuid::new_v4()}), 404).await;
    for (field, id) in [
        ("model_id", model),
        ("revision_id", revision),
        ("snapshot_id", snapshot),
    ] {
        reject(json!({"project_id": other, (field): id}), 404).await;
        reject(json!({"project_id": case.id, (field): Uuid::new_v4()}), 404).await;
    }
    for target in [
        json!({"project_id": case.id, "model_id": model, "revision_id": revision}),
        json!({"project_id": case.id, "model_id": model, "snapshot_id": snapshot}),
        json!({"project_id": case.id, "revision_id": revision, "snapshot_id": snapshot}),
    ] {
        reject(target, 422).await;
    }
    assert_eq!(api.queue(writer).await, before);
}

#[tokio::test]
async fn a_deleted_model_hides_the_whole_target_and_blocks_resume_and_reopen() {
    let storage = Rustfs::start().await;
    let case = Library::start(&storage).await;
    let api = &case.api;
    let peer = Uuid::new_v4();
    let model = uuid(&case.create_model("Spare", 201).await["id"]);
    let target = json!({"project_id": case.id, "model_id": model});
    let paused = api
        .create_design(peer, &design("Paused", &target), 201)
        .await;
    let done = api.create_design(peer, &design("Done", &target), 201).await;
    let aside = json!({"action": "set_aside", "id": paused["id"]});
    let complete = json!({"action": "complete", "id": done["id"]});
    api.change_design(peer, aside, 200).await;
    api.change_design(peer, complete, 200).await;
    owner_sql!(
        api.pool(),
        sqlx::query("delete from project_models where id=$1").bind(model),
        execute
    )
    .unwrap();

    let redacted = api.queue(peer).await;
    let unavailable = json!({"unavailable": true});
    let items = redacted["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items.contains(&item(&paused, "Paused", "set_aside", &unavailable)));
    assert!(items.contains(&item(&done, "Done", "completed", &unavailable)));
    api.create_design(peer, &design("New", &target), 404).await;
    for (action, receipt) in [("resume", paused), ("reopen", done)] {
        let change_request = json!({"action": action, "id": receipt["id"]});
        api.change_design(peer, change_request, 404).await;
    }
    assert_eq!(api.queue(peer).await, redacted);
}
