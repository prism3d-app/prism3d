use super::{Fixture, create_task, draft, printer};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

async fn add_part(fixture: &Fixture, on_hand: i32) -> Uuid {
    let response = fixture
        .send(
            Method::POST,
            "/supplies",
            Some(json!({"name": "Lubricant oil", "unit": "bottle", "on_hand": on_hand})),
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let result: Value = response.json().await.unwrap();
    Uuid::parse_str(result["id"].as_str().unwrap()).unwrap()
}

async fn part(fixture: &Fixture, id: Uuid) -> Value {
    let response = fixture
        .send(Method::GET, &format!("/supplies/{id}"), None)
        .await;
    assert_eq!(response.status(), StatusCode::OK);
    response.json().await.unwrap()
}

async fn complete(fixture: &Fixture, printer: Uuid) -> String {
    let task = create_task(fixture, printer, None).await;
    let id = task["id"].as_str().unwrap();
    let response = fixture
        .send(
            Method::POST,
            &format!("/{printer}/maintenance-tasks/{id}/complete"),
            None,
        )
        .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let id: Uuid = response.json().await.unwrap();
    format!("/{printer}/maintenance/{id}")
}

fn details(stock: Uuid) -> Value {
    let mut details = draft("Check desiccant", "2024-01-02");
    details["stock_part_id"] = json!(stock);
    details
}

#[tokio::test]
async fn a_completion_uses_one_unit_once_and_undo_returns_it_once() {
    let fixture = Fixture::offline().await;
    let machine = printer(&fixture.db.pool, 1).await;
    let oil = add_part(&fixture, 2).await;
    let path = complete(&fixture, machine).await;
    assert_eq!(fixture.list().await["entries"][0]["part_used"], Value::Null);
    assert_eq!(part(&fixture, oil).await["item"]["on_hand"], 2);

    let (first, retry) = tokio::join!(
        fixture.send(Method::PUT, &path, Some(details(oil))),
        fixture.send(Method::PUT, &path, Some(details(oil)))
    );
    assert_eq!(first.status(), StatusCode::NO_CONTENT);
    assert_eq!(retry.status(), StatusCode::NO_CONTENT);
    let stock = part(&fixture, oil).await;
    assert_eq!(stock["item"]["on_hand"], 1);
    assert_eq!(stock["history"][0]["kind"], "use");

    let item = format!("/supplies/{oil}");
    let renamed =
        json!({"revision": stock["item"]["revision"], "name": "Rail oil", "unit": "tube"});
    assert_eq!(
        fixture
            .send(Method::PUT, &item, Some(renamed))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let entry = fixture.list().await["entries"][0].clone();
    assert_eq!(entry["part"], "AMS 2");
    assert_eq!(
        entry["part_used"],
        json!({
            "part_id": oil, "name": "Lubricant oil", "unit": "bottle", "deducted": true,
        })
    );

    let (undo, retry) = tokio::join!(
        fixture.send(Method::DELETE, &path, None),
        fixture.send(Method::DELETE, &path, None)
    );
    let mut statuses = [undo.status().as_u16(), retry.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [204, 404]);
    assert_eq!(fixture.list().await["entries"], json!([]));
    let stock = part(&fixture, oil).await;
    assert_eq!(stock["item"]["on_hand"], 2);
    assert_eq!(stock["history"][0]["kind"], "return");
    assert_eq!(stock["history"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn zero_stock_is_recorded_without_deducting_or_returning_a_unit() {
    let fixture = Fixture::offline().await;
    let machine = printer(&fixture.db.pool, 1).await;
    let oil = add_part(&fixture, 0).await;
    let path = complete(&fixture, machine).await;
    assert_eq!(
        fixture
            .send(Method::PUT, &path, Some(details(oil)))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        fixture.list().await["entries"][0]["part_used"]["deducted"],
        false
    );
    let empty = part(&fixture, oil).await;
    assert_eq!(empty["item"]["on_hand"], 0);
    assert_eq!(empty["history"].as_array().unwrap().len(), 1);

    let item = format!("/supplies/{oil}/stock");
    let receipt = json!({"revision": empty["item"]["revision"], "kind": "receipt", "quantity": 4});
    assert_eq!(
        fixture
            .send(Method::POST, &item, Some(receipt))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        fixture
            .send(Method::PUT, &path, Some(details(oil)))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let before_undo = part(&fixture, oil).await;
    assert_eq!(before_undo["item"]["on_hand"], 4);
    assert_eq!(
        fixture.send(Method::DELETE, &path, None).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(part(&fixture, oil).await, before_undo);
}

#[tokio::test]
async fn a_missing_or_different_part_does_not_change_the_completion_or_inventory() {
    let fixture = Fixture::offline().await;
    let machine = printer(&fixture.db.pool, 1).await;
    let oil = add_part(&fixture, 2).await;
    let other = add_part(&fixture, 3).await;
    let path = complete(&fixture, machine).await;
    let before = fixture.list().await;
    assert_eq!(
        fixture
            .send(Method::PUT, &path, Some(details(Uuid::new_v4())))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(fixture.list().await, before);
    assert_eq!(
        fixture
            .send(Method::PUT, &path, Some(details(oil)))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );

    let saved = fixture.list().await;
    let response = fixture.send(Method::PUT, &path, Some(details(other))).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let error: Value = response.json().await.unwrap();
    assert_eq!(error["code"], "maintenance_part_already_recorded");
    assert_eq!(fixture.list().await, saved);
    assert_eq!(part(&fixture, oil).await["item"]["on_hand"], 1);
    assert_eq!(part(&fixture, other).await["item"]["on_hand"], 3);
}

#[tokio::test]
async fn a_free_text_maintenance_entry_cannot_use_stock() {
    let fixture = Fixture::offline().await;
    let machine = printer(&fixture.db.pool, 1).await;
    let part_id = add_part(&fixture, 3).await;
    assert_eq!(
        fixture.add(machine, details(part_id)).await.status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(fixture.list().await["entries"], json!([]));
    let manual = draft("Cleaned", "2024-01-02");
    assert_eq!(
        fixture.add(machine, manual).await.status(),
        StatusCode::CREATED
    );
    let before = fixture.list().await;
    let entry = before["entries"][0]["id"].as_str().unwrap();
    let path = format!("/{machine}/maintenance/{entry}");
    let response = fixture
        .send(Method::PUT, &path, Some(details(part_id)))
        .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(fixture.list().await, before);
    assert_eq!(part(&fixture, part_id).await["item"]["on_hand"], 3);
}
