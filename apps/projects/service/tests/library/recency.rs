use super::revisions::{Library, uuid};
use super::*;

const CREATED_AT: &str = "update projects set created_at = $2 where id = $1";
const SAVED_AT: &str = "update project_file_revisions set saved_at = $2 where id = $1";
const ORGANIZED_AT: &str = "update projects set organization_updated_at = $2 where id = $1";

async fn date(api: &Api, statement: &'static str, id: Uuid, day: u32) {
    let time = format!("2000-01-{day:02}T00:00:00.000000Z");
    let pool = api.pool();
    let rows = match pool.postgres() {
        Some(postgres) => sqlx::query(statement)
            .bind(id)
            .bind(time.parse::<chrono::DateTime<chrono::Utc>>().unwrap())
            .execute(postgres)
            .await
            .unwrap()
            .rows_affected(),
        None => sqlx::query(statement)
            .bind(id)
            .bind(time)
            .execute(pool.sqlite().unwrap())
            .await
            .unwrap()
            .rows_affected(),
    };
    assert_eq!(rows, 1);
}

async fn order(api: &Api, profile: Uuid, query: &str) -> Vec<Uuid> {
    let list = response_json(api.get(query, Some(profile)).await, 200).await;
    list["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(project_id)
        .collect()
}

async fn import_step(api: &Api, profile: Uuid, dest: Uuid, name: &str) -> Value {
    let form = local::upload(Uuid::new_v4(), dest, name, b"design");
    response_json(local::send(api, profile, form).await, 201).await
}

#[tokio::test]
async fn the_latest_save_on_any_file_reorders_the_library_regardless_of_its_extension_filter() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let dest = local::location(&api, writer).await;
    let bracket = import_step(&api, writer, dest, "Bracket.step").await;
    let lid = import_step(&api, writer, dest, "Lid.step").await;
    let case = Library {
        id: project_id(&bracket),
        imported: bracket,
        writer,
        api,
    };
    let lid_id = project_id(&lid);
    let mesh = case
        .save(
            revisions::upload(Uuid::new_v4(), "Mesh.stl", b"mesh", None),
            201,
        )
        .await;
    let mesh = uuid(&mesh["revision_id"]);
    date(&case.api, CREATED_AT, case.id, 1).await;
    date(&case.api, SAVED_AT, uuid(&case.imported["revision_id"]), 1).await;
    date(&case.api, SAVED_AT, mesh, 2).await;
    date(&case.api, CREATED_AT, lid_id, 3).await;
    date(&case.api, SAVED_AT, uuid(&lid["revision_id"]), 4).await;

    let filtered = "?extension=STEP";
    assert_eq!(order(&case.api, writer, filtered).await, [lid_id, case.id]);
    let saved = case
        .save(
            revisions::upload(Uuid::new_v4(), "Mesh.stl", b"new mesh", Some(mesh)),
            201,
        )
        .await;
    let saved = uuid(&saved["revision_id"]);
    date(&case.api, SAVED_AT, saved, 4).await;
    assert_eq!(order(&case.api, writer, filtered).await, [lid_id, case.id]);

    date(&case.api, SAVED_AT, saved, 5).await;
    for query in ["", filtered] {
        assert_eq!(order(&case.api, writer, query).await, [case.id, lid_id]);
    }
}

#[tokio::test]
async fn fileless_projects_reorder_for_actual_organization_changes_but_not_repeated_values() {
    let storage = Rustfs::start().await;
    let api = Api::start(storage.config()).await;
    let writer = Uuid::new_v4();
    let dest = local::location(&api, writer).await;
    let older = uuid(&start::start(&api, writer, &start::idea(dest), 201).await["project_id"]);
    let newer = uuid(&start::start(&api, writer, &start::idea(dest), 201).await["project_id"]);
    date(&api, CREATED_AT, older, 1).await;
    date(&api, CREATED_AT, newer, 3).await;
    assert_eq!(order(&api, writer, "").await, [newer, older]);

    organization::field(&api, older, writer, "stage", Value::Null).await;
    assert_eq!(order(&api, writer, "").await, [newer, older]);

    for (field, value) in [
        ("stage", json!("design")),
        ("stage", Value::Null),
        ("priority", json!("high")),
        ("status", json!("completed")),
    ] {
        let changed = organization::field(&api, older, writer, field, value.clone()).await;
        assert_eq!(changed[field], value);
        assert_eq!(order(&api, writer, "").await, [older, newer], "{field}");

        date(&api, ORGANIZED_AT, older, 2).await;
        let repeated = organization::field(&api, older, writer, field, value).await;
        assert_eq!(repeated, changed);
        assert_eq!(order(&api, writer, "").await, [newer, older], "{field}");
    }
}
