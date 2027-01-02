use std::sync::atomic::Ordering;

use reqwest::{Method, Response, StatusCode};
use sea_query::Query;
use serde_json::{Value, json};
use uuid::Uuid;

use super::Workshop;
use crate::database::query_pool;

mod catalog;
mod fitted;
mod intake;
mod replacement;
mod wear;

const LIST: &str = "/parts";

fn holding() -> Value {
    json!({"kind":"holding"})
}

fn part(name: &str, place: Value) -> Value {
    json!({"details":{"kind":"nozzle","name":name},"place":place})
}

async fn add(workshop: &Workshop, draft: Value) -> String {
    let [id] = add_parts(workshop, draft).await.try_into().unwrap();
    id
}

async fn add_parts(workshop: &Workshop, draft: Value) -> Vec<String> {
    let response = workshop.request_at(Method::POST, LIST, Some(draft)).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = response.json::<Value>().await.unwrap();
    let ids = serde_json::from_value(body["ids"].clone()).unwrap();
    assert_eq!(body, json!({"ids":ids}));
    ids
}

async fn detail(workshop: &Workshop, id: &str) -> Value {
    workshop.read_at(&format!("{LIST}/{id}")).await
}

async fn move_part(workshop: &Workshop, id: &str, revision: i32, destination: Value) -> Response {
    workshop
        .request_at(
            Method::POST,
            &format!("{LIST}/{id}/moves"),
            Some(json!({"revision":revision,"destination":destination})),
        )
        .await
}

async fn printer(workshop: &Workshop) -> Uuid {
    saved_printer(workshop, 10001).await
}

async fn saved_printer(workshop: &Workshop, fixture_id: u128) -> Uuid {
    let id = Uuid::from_u128(fixture_id);
    let insert = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "status"])
        .values_panic([
            id.into(),
            "Atlas".into(),
            "http://127.0.0.1:9".into(),
            "unavailable".into(),
        ])
        .take();
    query_pool!(&workshop._db.pool, insert, query_with, execute).unwrap();
    id
}

async fn refused(response: Response, status: StatusCode, code: &str) {
    assert_eq!(response.status(), status);
    assert_eq!(response.json::<Value>().await.unwrap()["code"], code);
}

#[tokio::test]
async fn identical_parts_have_separate_records_and_optional_purchase_details() {
    let workshop = Workshop::empty().await;
    let shelf = json!({"kind":"shelf","name":"Bin A"});
    let mut purchase = part(
        "  Brass nozzle  ",
        json!({"kind":"shelf","name":"  Bin A  "}),
    );
    purchase["details"]["code"] = json!("NW-07");
    purchase["details"]["catalog_entry"] = json!("example-nozzle");
    purchase["details"]["fit"] = json!({"kind":"models","models":["snapmaker-u1"]});
    purchase["details"]["purchase"] = json!({
        "seller":"  Example Tools  ",
        "bought_on":"2026-12-31",
        "order_number":"EX-72",
        "price":{"amount":"12.3400","currency":" eur "}
    });
    let bought = add(&workshop, purchase).await;
    let spare = add(&workshop, part("Brass nozzle", shelf.clone())).await;
    assert_ne!(bought, spare);
    let saved = detail(&workshop, &bought).await;
    assert_eq!(
        saved["part"],
        json!({
            "id":bought, "revision":1, "place":shelf,
            "worn":false,
            "details":{
                "kind":"nozzle","name":"Brass nozzle","catalog_entry":"example-nozzle","catalog_size":null,
                "code":"NW-07","fit":{"kind":"models","models":["snapmaker-u1"]},"added_on":null,
                "purchase":{
                    "seller":"Example Tools","bought_on":"2026-12-31","order_number":"EX-72",
                    "price":{"amount":"12.34","currency":"EUR"}
                }
            }
        })
    );
    assert_eq!(
        detail(&workshop, &spare).await["part"]["details"]["purchase"],
        Value::Null
    );
    let list = workshop.read_at(LIST).await;
    assert_eq!(list.as_array().unwrap().len(), 2);
    let listed = list
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == bought)
        .unwrap();
    let mut expected = saved["part"].clone();
    expected["return_shelf"] = json!("Bin A");
    expected["wear"] = saved["wear"].clone();
    assert_eq!(*listed, expected);
}

#[tokio::test]
async fn individual_parts_and_counted_supplies_are_distinct_even_when_the_names_match() {
    let workshop = Workshop::empty().await;
    let name = "Bench stock";
    let supply = workshop.add(json!({"name":name,"on_hand":3})).await;
    let part = add(&workshop, part(name, holding())).await;

    assert_eq!(workshop.read_at(LIST).await[0]["id"], part);
    assert_eq!(workshop.read("").await["items"][0]["id"], supply);
    assert_eq!(
        workshop
            .request(Method::GET, &format!("/{part}"), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workshop
            .request_at(Method::GET, &format!("{LIST}/{supply}"), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workshop
            .request_at(Method::POST, LIST, Some(json!({"name":name,"on_hand":3})))
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(workshop.read_at(LIST).await.as_array().unwrap().len(), 1);
    assert_eq!(workshop.read("").await["items"][0]["on_hand"], 3);
}

#[tokio::test]
async fn simultaneous_moves_from_one_revision_record_only_the_winner() {
    let workshop = Workshop::empty().await;
    let second_profile = Uuid::from_u128(73);
    let other = workshop.as_profile(second_profile).await;
    let id = add(&workshop, part("Spare nozzle", holding())).await;
    let first = json!({"kind":"shelf","name":"Bin A"});
    let second = json!({"kind":"shelf","name":"Bin B"});
    let (a, b) = tokio::join!(
        move_part(&workshop, &id, 1, first.clone()),
        move_part(&other, &id, 1, second.clone())
    );
    let (accepted, rejected, winner, profile) = if a.status() == StatusCode::NO_CONTENT {
        (a, b, first, Uuid::nil())
    } else {
        (b, a, second, second_profile)
    };
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
    refused(rejected, StatusCode::CONFLICT, "part_changed").await;
    let saved = detail(&workshop, &id).await;
    assert_eq!(saved["part"]["place"], winner);
    assert_eq!(saved["part"]["revision"], 2);
    let history = saved["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["previous_place"], holding());
    assert_eq!(history[0]["destination"], winner);
    assert_eq!(
        history[0]["actor"],
        json!({"kind":"person","profile_id":profile})
    );
    assert_eq!(history[1]["destination"], holding());
    assert_eq!(history[1]["previous_place"], Value::Null);
}

#[tokio::test]
async fn a_position_cannot_hold_two_parts_and_can_be_reused_after_retirement() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let printer = printer(&workshop).await;
    let fitted = json!({"kind":"printer","printer_id":printer,"position":"T0 nozzle"});
    let first = add(&workshop, part("First nozzle", fitted.clone())).await;
    let second = add(&workshop, part("Second nozzle", holding())).await;
    let installed = detail(&workshop, &first).await;
    refused(
        workshop
            .request_at(
                Method::POST,
                LIST,
                Some(part("Third nozzle", fitted.clone())),
            )
            .await,
        StatusCode::CONFLICT,
        "part_position_occupied",
    )
    .await;
    refused(
        move_part(&workshop, &second, 1, fitted.clone()).await,
        StatusCode::CONFLICT,
        "part_position_occupied",
    )
    .await;
    let unchanged = detail(&workshop, &second).await;
    assert_eq!(unchanged["part"]["place"], holding());
    assert_eq!(unchanged["history"].as_array().unwrap().len(), 1);
    assert_eq!(detail(&workshop, &first).await, installed);
    assert_eq!(workshop.read_at(LIST).await.as_array().unwrap().len(), 2);

    let retired = json!({"kind":"retired"});
    assert_eq!(
        move_part(&workshop, &first, 1, retired.clone())
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        move_part(&workshop, &second, 1, fitted.clone())
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let previous = detail(&workshop, &first).await;
    assert_eq!(previous["part"]["place"], retired);
    assert_eq!(previous["history"][0]["previous_place"], fitted);
    assert_eq!(previous["history"][1]["destination"], fitted);
    assert_eq!(detail(&workshop, &second).await["part"]["place"], fitted);
    refused(
        move_part(&workshop, &first, 2, holding()).await,
        StatusCode::CONFLICT,
        "part_retired",
    )
    .await;
    assert_eq!(detail(&workshop, &first).await, previous);
}

#[tokio::test]
async fn a_part_cannot_be_moved_to_an_unknown_printer() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = add(&workshop, part("Spare nozzle", holding())).await;
    let before = detail(&workshop, &id).await;
    refused(
        move_part(
            &workshop,
            &id,
            1,
            json!({"kind":"printer","printer_id":Uuid::from_u128(404),"position":"T0"}),
        )
        .await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "part_printer_missing",
    )
    .await;
    assert_eq!(detail(&workshop, &id).await, before);
}

#[tokio::test]
async fn invalid_part_locations_and_details_do_not_create_stock() {
    let workshop = Workshop::empty().await;
    let mut incompatible = part("Nozzle", holding());
    incompatible["details"]["fit"] = json!({"kind":"models","models":["unknown"]});
    let mut negative_price = part("Nozzle", holding());
    negative_price["details"]["purchase"] = json!({"price":{"amount":"-1","currency":"EUR"}});
    for draft in [
        part(" ", holding()),
        part("Nozzle", json!({"kind":"retired"})),
        part("Nozzle", json!({"kind":"shelf","name":"  "})),
        part(
            "Nozzle",
            json!({"kind":"printer","printer_id":Uuid::from_u128(404),"position":" "}),
        ),
        incompatible,
        negative_price,
    ] {
        refused(
            workshop.request_at(Method::POST, LIST, Some(draft)).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "part_input",
        )
        .await;
    }
    assert_eq!(workshop.read_at(LIST).await, json!([]));
}

#[tokio::test]
async fn recording_the_same_place_does_not_add_a_move() {
    let workshop = Workshop::empty().await;
    let shelf = json!({"kind":"shelf","name":"Bin C"});
    let id = add(&workshop, part("Nozzle", shelf)).await;
    let before = detail(&workshop, &id).await;
    assert_eq!(
        move_part(&workshop, &id, 1, json!({"kind":"shelf","name":" Bin C "}))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(detail(&workshop, &id).await, before);
}

#[tokio::test]
async fn two_parts_cannot_claim_the_same_empty_position() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let printer = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":printer,"position":"bed"});
    let first = add(&workshop, part("Part A", holding())).await;
    let second = add(&workshop, part("Part B", holding())).await;

    let (a, b) = tokio::join!(
        move_part(&workshop, &first, 1, position.clone()),
        move_part(&workshop, &second, 1, position.clone()),
    );
    let (accepted, rejected, winner, other) = if a.status() == StatusCode::NO_CONTENT {
        (a, b, first, second)
    } else {
        (b, a, second, first)
    };
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
    refused(rejected, StatusCode::CONFLICT, "part_position_occupied").await;
    assert_eq!(detail(&workshop, &winner).await["part"]["place"], position);
    let unchanged = detail(&workshop, &other).await;
    assert_eq!(unchanged["part"]["place"], holding());
    assert_eq!(unchanged["history"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_stock_editor_without_printer_access_cannot_fit_or_remove_parts_on_it() {
    let workshop = Workshop::empty().await;
    let printer = printer(&workshop).await;
    let fitted = json!({"kind":"printer","printer_id":printer,"position":"T0"});
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let installed = add(&workshop, part("Fitted nozzle", fitted.clone())).await;
    workshop.identity.admin.store(false, Ordering::SeqCst);
    let spare = add(&workshop, part("Spare nozzle", holding())).await;
    let installed_before = detail(&workshop, &installed).await;
    let spare_before = detail(&workshop, &spare).await;

    assert_eq!(
        workshop
            .request_at(Method::POST, LIST, Some(part("New nozzle", fitted.clone())))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        move_part(&workshop, &spare, 1, fitted).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        move_part(&workshop, &installed, 1, holding())
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(detail(&workshop, &installed).await, installed_before);
    assert_eq!(detail(&workshop, &spare).await, spare_before);
    assert_eq!(workshop.read_at(LIST).await.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn removing_a_printer_requires_moving_its_parts_without_erasing_their_history() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let printer = printer(&workshop).await;
    let fitted = json!({"kind":"printer","printer_id":printer,"position":"T0"});
    let id = add(&workshop, part("Fitted nozzle", fitted.clone())).await;
    let url = format!("{}/{printer}", workshop.address);
    refused(
        workshop.client.delete(&url).send().await.unwrap(),
        StatusCode::CONFLICT,
        "printer_has_fitted_parts",
    )
    .await;
    assert_eq!(
        move_part(&workshop, &id, 1, holding()).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workshop.client.delete(url).send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        detail(&workshop, &id).await["history"][0]["previous_place"],
        fitted
    );
}
