use super::*;

async fn patch(api: &Api, project: Uuid, profile: Option<Uuid>, change: Value) -> Response {
    let request = api
        .project_request(reqwest::Method::PATCH, project, "organization")
        .json(&change);
    let request = match profile {
        Some(profile) => request
            .header("X-Prism3D-Profile", profile.to_string())
            .header("X-Prism3D-Role", "user"),
        None => request,
    };
    request.send().await.unwrap()
}

pub(super) async fn field(
    api: &Api,
    project: Uuid,
    profile: Uuid,
    field: &str,
    value: Value,
) -> Value {
    let response = patch(
        api,
        project,
        Some(profile),
        json!({"field": field, "value": value}),
    )
    .await;
    response_json(response, 200).await
}

async fn starter(api: &Api, profile: Uuid) -> Uuid {
    let location = local::location(api, profile).await;
    revisions::uuid(&start::start(api, profile, &start::idea(location), 201).await["project_id"])
}

#[tokio::test]
async fn both_profiles_edit_the_same_organization_without_changing_the_file_generation() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    let project = starter(&api, first).await;
    let path = format!("/{project}");
    let mut detail = response_json(api.get(&path, Some(second)).await, 200).await;
    let before = json!({"stage": null, "priority": "normal", "status": "active"});
    assert_eq!(detail["organization"], before);
    let files = format!("{path}/files");
    let inventory = response_json(api.get(&files, Some(first)).await, 200).await;
    assert_eq!(inventory["files"], json!([]));
    assert_eq!(
        field(&api, project, first, "priority", json!("high")).await,
        json!({"stage": null, "priority": "high", "status": "active"})
    );
    for stage in ["idea", "design", "preparing", "testing", "ready"] {
        assert_eq!(
            field(&api, project, second, "stage", json!(stage)).await,
            json!({"stage": stage, "priority": "high", "status": "active"})
        );
    }
    for status in ["set_aside", "completed", "active"] {
        assert_eq!(
            field(&api, project, first, "status", json!(status)).await,
            json!({"stage": "ready", "priority": "high", "status": status})
        );
    }
    assert_eq!(
        field(&api, project, second, "stage", Value::Null).await,
        json!({"stage": null, "priority": "high", "status": "active"})
    );
    assert_eq!(
        field(&api, project, second, "priority", json!("low")).await,
        json!({"stage": null, "priority": "low", "status": "active"})
    );
    let saved = field(&api, project, second, "priority", json!("normal")).await;
    assert_eq!(saved, before);

    detail["organization"] = saved;
    assert_eq!(
        response_json(api.get(&path, Some(first)).await, 200).await,
        detail
    );
    let list = response_json(api.get("", Some(second)).await, 200).await;
    assert_eq!(list["projects"], json!([detail]));
    assert_eq!(
        response_json(api.get(&files, Some(second)).await, 200).await,
        inventory
    );
}

#[tokio::test]
async fn simultaneous_updates_to_different_fields_both_survive() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    let project = starter(&api, first).await;
    let (stage, status) = tokio::join!(
        field(&api, project, first, "stage", json!("testing")),
        field(&api, project, second, "status", json!("set_aside")),
    );
    let merged = json!({"stage": "testing", "priority": "normal", "status": "set_aside"});
    assert!(stage == merged || status == merged);
    let detail = response_json(api.get(&format!("/{project}"), Some(first)).await, 200).await;
    assert_eq!(detail["organization"], merged);
}

#[tokio::test]
async fn invalid_and_unsigned_patches_leave_organization_unchanged() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let profile = Uuid::new_v4();
    let project = starter(&api, profile).await;
    for change in [
        json!({"field": "notes", "value": "private"}),
        json!({"field": "stage", "value": "finished"}),
        json!({"field": "priority", "value": "ready"}),
        json!({"field": "status", "value": "paused"}),
        json!({"field": "stage"}),
        json!({"field": "priority", "value": null}),
        json!({"field": "status", "value": null}),
        json!({"field": "stage", "value": "testing", "status": "completed"}),
    ] {
        response_json(patch(&api, project, Some(profile), change).await, 400).await;
    }
    let valid = json!({"field": "stage", "value": "design"});
    response_json(patch(&api, project, None, valid.clone()).await, 401).await;
    response_json(patch(&api, Uuid::new_v4(), Some(profile), valid).await, 404).await;
    let oversized = json!({"field": "stage", "value": "x".repeat(4096)});
    response_json(patch(&api, project, Some(profile), oversized).await, 413).await;
    let detail = response_json(api.get(&format!("/{project}"), Some(profile)).await, 200).await;
    assert_eq!(
        detail["organization"],
        json!({"stage": null, "priority": "normal", "status": "active"})
    );
}
