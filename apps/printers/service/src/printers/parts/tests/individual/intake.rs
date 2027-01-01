use std::collections::HashSet;
use std::sync::atomic::Ordering;

use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{LIST, Workshop, add_parts, detail, holding, part, printer, refused};
use crate::database::Pool;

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
        let (prefix, identity) = code.split_once('-').unwrap();
        assert_eq!(prefix, "P");
        assert_eq!(
            identity.parse::<Uuid>().unwrap(),
            id.parse::<Uuid>().unwrap()
        );
        codes.insert(code.to_owned());
        details["code"] = json!(code);
        details["fit"] = json!({"kind":"unknown"});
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
