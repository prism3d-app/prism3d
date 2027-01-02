use std::sync::atomic::Ordering;

use reqwest::{Method, Response, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use super::intake::{allow_only_one_part_history_entry, catalog_part};
use super::{LIST, Workshop, add, detail, holding, move_part, part, printer, refused};

async fn change(workshop: &Workshop, id: &str, body: Value) -> Response {
    workshop
        .request_at(Method::PUT, &format!("{LIST}/{id}/catalog"), Some(body))
        .await
}

fn association(revision: i32, entry: Option<&str>, size: Option<&str>) -> Value {
    json!({"revision":revision, "catalog_entry":entry, "catalog_size":size})
}

#[tokio::test]
async fn link_and_unlink_keep_the_same_part_custom_fit_purchase_place_and_prior_history() {
    let workshop = Workshop::empty().await;
    let profile = Uuid::from_u128(45);
    let editor = workshop.as_profile(profile).await;
    let shelf = json!({"kind":"shelf","name":"Bin B"});
    let mut draft = catalog_part(shelf.clone());
    draft["details"]["catalog_entry"] = Value::Null;
    draft["details"]["catalog_size"] = Value::Null;
    draft["details"]["fit"] = json!({"kind":"models","models":["snapmaker-u1"]});
    draft["details"]["added_on"] = json!("2020-02-29");
    let id = add(&workshop, draft).await;
    assert_eq!(
        move_part(&workshop, &id, 1, holding()).await.status(),
        StatusCode::NO_CONTENT
    );
    let before = detail(&workshop, &id).await;
    let size = r#"{"diameter_mm":0.6,"thread":"M6"}"#;
    assert_eq!(
        change(
            &editor,
            &id,
            association(2, Some("example-nozzle"), Some(size))
        )
        .await
        .status(),
        StatusCode::NO_CONTENT,
    );
    let linked = detail(&workshop, &id).await;
    let mut expected = before["part"].clone();
    expected["revision"] = json!(3);
    expected["details"]["catalog_entry"] = json!("example-nozzle");
    expected["details"]["catalog_size"] = json!(size);
    assert_eq!(linked["part"], expected);
    assert_catalog_history(
        &linked,
        profile,
        3,
        json!({
            "kind":"linked","catalog_entry":"example-nozzle","catalog_size":size
        }),
    );
    assert_eq!(
        linked["history"].as_array().unwrap()[1..],
        before["history"].as_array().unwrap()[..]
    );
    let list = workshop.read_at(LIST).await;
    expected["return_shelf"] = json!("Bin B");
    expected["wear"] = linked["wear"].clone();
    assert_eq!(list, json!([expected]));

    assert_eq!(
        change(&editor, &id, association(3, None, None))
            .await
            .status(),
        StatusCode::NO_CONTENT,
    );
    let unlinked = detail(&workshop, &id).await;
    let mut expected = before["part"].clone();
    expected["revision"] = json!(4);
    assert_eq!(unlinked["part"], expected);
    assert_catalog_history(&unlinked, profile, 4, json!({"kind":"unlinked"}));
    assert_eq!(
        unlinked["history"].as_array().unwrap()[1..],
        linked["history"].as_array().unwrap()[..]
    );
}

fn assert_catalog_history(saved: &Value, profile: Uuid, revision: i32, catalog: Value) {
    let event = &saved["history"][0];
    assert_eq!(event["part_revision"], revision);
    assert_eq!(
        event["actor"],
        json!({"kind":"person","profile_id":profile})
    );
    assert_eq!(event["previous_place"], saved["part"]["place"]);
    assert_eq!(event["destination"], saved["part"]["place"]);
    assert_eq!(event["catalog_change"], catalog);
}

#[tokio::test]
async fn a_link_and_move_from_one_revision_cannot_both_commit() {
    let workshop = Workshop::empty().await;
    let id = add(&workshop, part("Nozzle", holding())).await;
    let shelf = json!({"kind":"shelf","name":"Bin C"});
    let (link, movement) = tokio::join!(
        change(&workshop, &id, association(1, Some("example"), None)),
        move_part(&workshop, &id, 1, shelf.clone())
    );
    let saved = detail(&workshop, &id).await;
    if link.status() == StatusCode::NO_CONTENT {
        refused(movement, StatusCode::CONFLICT, "part_changed").await;
        assert_eq!(saved["part"]["place"], holding());
        assert_catalog_history(
            &saved,
            Uuid::nil(),
            2,
            json!({
                "kind":"linked","catalog_entry":"example","catalog_size":null
            }),
        );
    } else {
        assert_eq!(movement.status(), StatusCode::NO_CONTENT);
        refused(link, StatusCode::CONFLICT, "part_changed").await;
        assert_eq!(saved["part"]["place"], shelf);
        assert_eq!(saved["part"]["details"]["catalog_entry"], Value::Null);
        assert_eq!(
            saved["history"][0].get("catalog_change"),
            Some(&Value::Null)
        );
    }
    assert_eq!(saved["part"]["revision"], 2);
    assert_eq!(saved["history"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn reapplying_an_association_is_a_noop_but_an_old_revision_is_still_rejected() {
    let workshop = Workshop::empty().await;
    let id = add(&workshop, catalog_part(holding())).await;
    let before = detail(&workshop, &id).await;
    let entry = before["part"]["details"]["catalog_entry"].as_str();
    let size = before["part"]["details"]["catalog_size"].as_str();
    assert_eq!(
        change(&workshop, &id, association(1, entry, size))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(detail(&workshop, &id).await, before);
    assert_eq!(
        change(&workshop, &id, association(1, None, None))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let unlinked = detail(&workshop, &id).await;
    refused(
        change(&workshop, &id, association(1, None, None)).await,
        StatusCode::CONFLICT,
        "part_changed",
    )
    .await;
    assert_eq!(detail(&workshop, &id).await, unlinked);
}

#[tokio::test]
async fn catalog_edits_need_inventory_access_and_the_assignment_grant_when_fitted() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let printer = printer(&workshop).await;
    let fitted = add(
        &workshop,
        part(
            "Fitted",
            json!({"kind":"printer","printer_id":printer,"position":"T0"}),
        ),
    )
    .await;
    let before = detail(&workshop, &fitted).await;
    let editor = workshop.as_profile(Uuid::from_u128(19)).await;
    let update = association(1, Some("example"), None);
    assert_eq!(
        change(&editor, &fitted, update.clone()).await.status(),
        StatusCode::FORBIDDEN
    );

    let spare = add(&workshop, part("Spare", holding())).await;
    let spare_before = detail(&workshop, &spare).await;
    editor.identity.denied.store(true, Ordering::SeqCst);
    assert_eq!(
        change(&editor, &spare, update.clone()).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(detail(&workshop, &fitted).await, before);
    assert_eq!(detail(&workshop, &spare).await, spare_before);

    assert_eq!(
        change(&workshop, &fitted, update).await.status(),
        StatusCode::NO_CONTENT
    );
    let updated = detail(&workshop, &fitted).await;
    assert_eq!(updated["part"]["place"], before["part"]["place"]);
    assert_eq!(updated["part"]["details"]["catalog_entry"], "example");
    assert_eq!(updated["part"]["revision"], 2);
}

#[tokio::test]
async fn catalog_edits_only_accept_an_explicit_valid_association_for_an_existing_part() {
    let workshop = Workshop::empty().await;
    let id = add(&workshop, catalog_part(holding())).await;
    let before = detail(&workshop, &id).await;
    for body in [
        json!({"revision":1,"catalog_entry":"example"}),
        json!({"revision":1,"catalog_size":null}),
        json!({"revision":1,"catalog_entry":null,"catalog_size":null,"name":"Rewrite"}),
    ] {
        assert_eq!(
            change(&workshop, &id, body).await.status(),
            StatusCode::BAD_REQUEST
        );
    }
    for body in [association(0, None, None), association(1, None, Some("m6"))] {
        refused(
            change(&workshop, &id, body).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "part_input",
        )
        .await;
    }
    assert_eq!(
        change(
            &workshop,
            &Uuid::from_u128(999).to_string(),
            association(1, None, None)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND,
    );
    assert_eq!(detail(&workshop, &id).await, before);
}

#[tokio::test]
async fn if_catalog_history_fails_the_new_association_and_revision_roll_back() {
    let workshop = Workshop::empty().await;
    let id = add(&workshop, part("Nozzle", holding())).await;
    let before = detail(&workshop, &id).await;
    let update = association(1, Some("example"), None);
    allow_only_one_part_history_entry(&workshop, true).await;
    assert_eq!(
        change(&workshop, &id, update.clone()).await.status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(detail(&workshop, &id).await, before);

    allow_only_one_part_history_entry(&workshop, false).await;
    assert_eq!(
        change(&workshop, &id, update).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_catalog_history(
        &detail(&workshop, &id).await,
        Uuid::nil(),
        2,
        json!({
            "kind":"linked","catalog_entry":"example","catalog_size":null
        }),
    );
}
