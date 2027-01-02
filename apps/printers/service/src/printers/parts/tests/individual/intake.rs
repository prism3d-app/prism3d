use std::collections::HashSet;
use std::sync::atomic::Ordering;

use chrono::{DateTime, NaiveDate, Utc};
use reqwest::{Method, StatusCode};
use sea_query::{Expr, ExprTrait, Query};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{LIST, Workshop, add, add_parts, detail, holding, part, printer, refused};
use crate::database::{Pool, query_pool};

pub(super) fn catalog_part(place: Value) -> Value {
    let mut draft = part("Hardened nozzle", place);
    draft["details"]["catalog_entry"] = json!("example-nozzle");
    draft["details"]["catalog_size"] = json!(r#"{"diameter_mm":0.6,"thread":"M6"}"#);
    draft["details"]["purchase"] = json!({
        "seller":"Example Tools", "bought_on":"2026-12-31",
        "order_number":"EX-72", "price":{"amount":"12.34","currency":"EUR"}
    });
    draft
}

#[tokio::test]
async fn a_catalog_quantity_adds_individual_parts_with_the_same_purchase_and_distinct_codes() {
    let workshop = Workshop::empty().await;
    let shelf = json!({"kind":"shelf","name":"Bin A"});
    let mut draft = catalog_part(shelf.clone());
    draft["quantity"] = json!(3);
    let ids = add_parts(&workshop, draft.clone()).await;
    assert_eq!(ids.len(), 3);
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), 3);

    let mut codes = HashSet::new();
    for id in &ids {
        let saved = detail(&workshop, id).await;
        assert_eq!(saved["part"]["id"], *id);
        assert_eq!(saved["part"]["place"], shelf);
        assert_eq!(saved["part"]["revision"], 1);
        let mut details = draft["details"].clone();
        let code = saved["part"]["details"]["code"].as_str().unwrap();
        assert_generated_code(code, id);
        codes.insert(code.to_owned());
        details["code"] = json!(code);
        details["fit"] = json!({"kind":"unknown"});
        details["added_on"] = Value::Null;
        assert_eq!(saved["part"]["details"], details);
        let [opening] = saved["history"].as_array().unwrap().as_slice() else {
            panic!("expected one opening entry");
        };
        assert_eq!(opening["part_revision"], 1);
        assert_eq!(opening["destination"], shelf);
        assert_eq!(
            opening["actor"],
            json!({"kind":"person","profile_id":Uuid::nil()})
        );
        assert_eq!(opening.get("catalog_change"), Some(&Value::Null));
    }
    assert_eq!(codes.len(), 3);
}

#[tokio::test]
async fn custom_parts_for_any_printer_get_separate_generated_codes_without_a_purchase() {
    let workshop = Workshop::empty().await;
    let draft = json!({
        "details":{"kind":"other","name":"Printed cable guide","fit":{"kind":"universal"}},
        "place":holding(),
        "quantity":2
    });
    let ids = add_parts(&workshop, draft).await;
    let list = workshop.read_at(LIST).await;
    let listed = list.as_array().unwrap();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert_eq!(listed.len(), 2);
    for id in &ids {
        let row = listed.iter().find(|row| row["id"] == *id).unwrap();
        let details = &row["details"];
        assert_eq!(
            *details,
            json!({
                "kind":"other","name":"Printed cable guide","fit":{"kind":"universal"},
                "catalog_entry":null,"catalog_size":null,"purchase":null,"added_on":null,
                "code":details["code"]
            })
        );
        assert_generated_code(details["code"].as_str().unwrap(), id);
        assert_eq!(detail(&workshop, id).await["part"]["details"], *details);
    }
}

fn assert_generated_code(code: &str, id: &str) {
    let (prefix, identity) = code.split_once('-').unwrap();
    assert_eq!(prefix, "P");
    assert_eq!(
        identity.parse::<Uuid>().unwrap(),
        id.parse::<Uuid>().unwrap()
    );
}

#[tokio::test]
async fn a_backdated_added_on_does_not_backdate_the_opening_history() {
    let workshop = Workshop::empty().await;
    let date = "2000-02-29";
    let mut draft = part("Spare nozzle", holding());
    draft["details"]["added_on"] = json!(date);
    let id = add(&workshop, draft).await;

    let saved = detail(&workshop, &id).await;
    assert_eq!(saved["part"]["details"]["added_on"], date);
    assert_eq!(workshop.read_at(LIST).await[0]["details"]["added_on"], date);
    let [opening] = saved["history"].as_array().unwrap().as_slice() else {
        panic!("expected one opening entry");
    };
    assert_eq!(opening["part_revision"], 1);
    let logged_at: DateTime<Utc> = serde_json::from_value(opening["logged_at"].clone()).unwrap();
    assert!(logged_at.date_naive() > date.parse::<NaiveDate>().unwrap());
}

#[tokio::test]
async fn malformed_and_future_added_on_dates_do_not_add_any_parts() {
    let workshop = Workshop::empty().await;
    let mut draft = part("Spare nozzle", holding());
    draft["quantity"] = json!(2);
    for malformed in ["2001-02-29", "2000-02-29T12:00:00Z"] {
        draft["details"]["added_on"] = json!(malformed);
        assert_eq!(
            workshop
                .request_at(Method::POST, LIST, Some(draft.clone()))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    draft["details"]["added_on"] = json!("9999-01-01");
    refused(
        workshop
            .request_at(Method::POST, LIST, Some(draft.clone()))
            .await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "part_input",
    )
    .await;
    assert_eq!(workshop.read_at(LIST).await, json!([]));

    draft["details"]["added_on"] = Value::Null;
    assert_eq!(add_parts(&workshop, draft).await.len(), 2);
    let list = workshop.read_at(LIST).await;
    let listed = list.as_array().unwrap();
    assert_eq!(listed.len(), 2);
    for row in listed {
        assert_eq!(row["details"].get("added_on"), Some(&Value::Null));
    }
}

#[tokio::test]
async fn old_parts_without_a_date_or_code_still_read_with_both_fields_null() {
    let workshop = Workshop::empty().await;
    let id = add(&workshop, part("Spare nozzle", holding())).await;
    let details = json!({"kind":"nozzle","name":"Spare nozzle","code":null});
    let update = Query::update()
        .table("printer_individual_parts")
        .value("details", details)
        .and_where(Expr::col("id").eq(id.parse::<Uuid>().unwrap()))
        .take();
    query_pool!(&workshop._db.pool, update, query_with, execute).unwrap();

    let saved = detail(&workshop, &id).await;
    let list = workshop.read_at(LIST).await;
    for details in [&saved["part"]["details"], &list[0]["details"]] {
        assert_eq!(details.get("added_on"), Some(&Value::Null));
        assert_eq!(details.get("code"), Some(&Value::Null));
    }
}

#[tokio::test]
async fn quantity_can_reach_fifty_but_cannot_repeat_an_explicit_code_or_fitted_position() {
    let workshop = Workshop::empty().await;
    let printer = printer(&workshop).await;
    let mut coded = catalog_part(holding());
    coded["details"]["code"] = json!("NW-07");
    let mut fitted = catalog_part(json!({"kind":"printer","printer_id":printer,"position":"T0"}));
    for (mut draft, quantity) in [
        (catalog_part(holding()), 0),
        (catalog_part(holding()), -1),
        (catalog_part(holding()), 51),
        (coded.clone(), 2),
        (fitted.clone(), 2),
    ] {
        draft["quantity"] = json!(quantity);
        refused(
            workshop.request_at(Method::POST, LIST, Some(draft)).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "part_input",
        )
        .await;
    }
    assert_eq!(workshop.read_at(LIST).await, json!([]));
    workshop.identity.admin.store(true, Ordering::SeqCst);
    fitted["quantity"] = json!(1);
    let ids = add_parts(&workshop, fitted.clone()).await;
    assert_eq!(ids.len(), 1);
    assert_eq!(
        detail(&workshop, &ids[0]).await["part"]["place"],
        fitted["place"]
    );
    let ids = add_parts(&workshop, coded).await;
    assert_eq!(ids.len(), 1);
    assert_eq!(
        detail(&workshop, &ids[0]).await["part"]["details"]["code"],
        "NW-07"
    );
    let mut maximum = catalog_part(holding());
    maximum["quantity"] = json!(50);
    assert_eq!(add_parts(&workshop, maximum).await.len(), 50);
    assert_eq!(workshop.read_at(LIST).await.as_array().unwrap().len(), 52);
}

#[tokio::test]
async fn a_catalog_part_cannot_be_added_to_a_missing_printer() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let fitted =
        catalog_part(json!({"kind":"printer","printer_id":Uuid::from_u128(404),"position":"T0"}));
    refused(
        workshop.request_at(Method::POST, LIST, Some(fitted)).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "part_printer_missing",
    )
    .await;
    assert_eq!(workshop.read_at(LIST).await, json!([]));
}

#[tokio::test]
async fn a_size_key_requires_an_entry_and_is_validated_without_normalizing_it() {
    let workshop = Workshop::empty().await;
    for (entry, size) in [
        (Value::Null, json!("m6")),
        (json!(""), json!("m6")),
        (json!("example"), json!(" \t ")),
        (json!("example"), json!("bad\0key")),
        (json!("example"), json!("a".repeat(257))),
    ] {
        let mut draft = part("Nozzle", holding());
        draft["details"]["catalog_entry"] = entry;
        draft["details"]["catalog_size"] = size;
        refused(
            workshop.request_at(Method::POST, LIST, Some(draft)).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "part_input",
        )
        .await;
    }
    assert_eq!(workshop.read_at(LIST).await, json!([]));

    let mut draft = catalog_part(holding());
    let key = format!(" {} ", "é".repeat(254));
    draft["details"]["catalog_size"] = json!(key);
    let id = super::add(&workshop, draft).await;
    assert_eq!(
        detail(&workshop, &id).await["part"]["details"]["catalog_size"],
        key
    );
}

#[tokio::test]
async fn if_a_later_opening_entry_fails_no_part_in_the_batch_is_added() {
    let workshop = Workshop::empty().await;
    let mut draft = catalog_part(holding());
    draft["quantity"] = json!(3);
    allow_only_one_part_history_entry(&workshop, true).await;
    let response = workshop
        .request_at(Method::POST, LIST, Some(draft.clone()))
        .await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(workshop.read_at(LIST).await, json!([]));

    allow_only_one_part_history_entry(&workshop, false).await;
    assert_eq!(add_parts(&workshop, draft).await.len(), 3);
    assert_eq!(workshop.read_at(LIST).await.as_array().unwrap().len(), 3);
}

pub(super) async fn allow_only_one_part_history_entry(workshop: &Workshop, active: bool) {
    // A fresh fixture can save its first history entry but not any subsequent one.
    let statement = if active {
        "CREATE UNIQUE INDEX one_part_history_entry ON printer_individual_part_moves ((1))"
    } else {
        "DROP INDEX one_part_history_entry"
    };
    let query = sqlx::raw_sql(statement);
    match &workshop._db.pool {
        Pool::Postgres(pool) => {
            query.execute(pool).await.unwrap();
        }
        Pool::Sqlite(pool) => {
            query.execute(pool).await.unwrap();
        }
    }
}
