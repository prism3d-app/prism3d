use super::{
    LIST, Workshop, add, detail, holding, move_part, part, printer, refused, saved_printer,
};
use crate::database::Pool;
use reqwest::{Method, Response, StatusCode};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use uuid::Uuid;

async fn replace(
    workshop: &Workshop,
    mover: &str,
    revision: i32,
    destination: &Value,
    occupant: &str,
    occupant_revision: i32,
) -> Response {
    workshop
        .request_at(
            Method::POST,
            &format!("{LIST}/{mover}/moves"),
            Some(json!({
                "revision": revision,
                "destination": destination,
                "replacement": {"id": occupant, "revision": occupant_revision}
            })),
        )
        .await
}

#[tokio::test]
async fn confirmed_replacement_uses_the_latest_shelf_and_records_both_moves() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let older_shelf = json!({"kind":"shelf","name":"Bin A"});
    let latest_shelf = json!({"kind":"shelf","name":"Bin B"});
    let occupant = add(&workshop, part("Installed", older_shelf)).await;
    let mover = add(&workshop, part("Spare", holding())).await;
    for (revision, destination) in [
        (1, latest_shelf.clone()),
        (2, holding()),
        (3, position.clone()),
    ] {
        assert_eq!(
            move_part(&workshop, &occupant, revision, destination)
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
    }
    let list = workshop.read_at(LIST).await;
    assert_eq!(list[0]["id"], occupant);
    assert_eq!(list[0]["revision"], 4);
    assert_eq!(list[0]["return_shelf"], "Bin B");
    assert_eq!(list[1]["id"], mover);
    assert_eq!(list[1]["return_shelf"], Value::Null);

    let profile = Uuid::from_u128(88);
    let editor = workshop.as_profile(profile).await;
    editor.identity.admin.store(true, Ordering::SeqCst);
    assert_eq!(
        replace(&editor, &mover, 1, &position, &occupant, 4)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let fitted = detail(&workshop, &mover).await;
    let returned = detail(&workshop, &occupant).await;
    for (saved, from, to, revision) in [
        (fitted, holding(), position.clone(), 2),
        (returned, position, latest_shelf, 5),
    ] {
        assert_eq!(saved["part"]["place"], to);
        assert_eq!(saved["part"]["revision"], revision);
        let history = saved["history"].as_array().unwrap();
        assert_eq!(history.len(), revision);
        assert_eq!(history[0]["part_revision"], revision);
        assert_eq!(history[0]["previous_place"], from);
        assert_eq!(history[0]["destination"], to);
        assert_eq!(
            history[0]["actor"],
            json!({"kind":"person","profile_id":profile})
        );
    }
}

#[tokio::test]
async fn confirmed_replacement_without_any_shelf_returns_the_part_to_holding() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let occupant = add(&workshop, part("Installed", position.clone())).await;
    let mover = add(&workshop, part("Spare", holding())).await;
    assert_eq!(
        replace(&workshop, &mover, 1, &position, &occupant, 1)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let returned = detail(&workshop, &occupant).await;
    assert_eq!(returned["part"]["place"], holding());
    assert_eq!(returned["history"][0]["previous_place"], position);
    assert_eq!(returned["history"][0]["destination"], holding());
    assert_eq!(detail(&workshop, &mover).await["part"]["place"], position);
}

#[tokio::test]
async fn an_occupant_that_left_and_came_back_requires_a_fresh_confirmation() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let occupant = add(&workshop, part("Installed", position.clone())).await;
    let mover = add(&workshop, part("Spare", holding())).await;
    assert_eq!(
        move_part(&workshop, &occupant, 1, holding()).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        move_part(&workshop, &occupant, 2, position.clone())
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let before = detail(&workshop, &occupant).await;
    let spare = detail(&workshop, &mover).await;
    refused(
        replace(&workshop, &mover, 1, &position, &occupant, 1).await,
        StatusCode::CONFLICT,
        "part_changed",
    )
    .await;
    assert_eq!(detail(&workshop, &occupant).await, before);
    assert_eq!(detail(&workshop, &mover).await, spare);
}

#[tokio::test]
async fn a_replacement_cannot_target_another_position_or_follow_the_reviewed_part() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let first = printer(&workshop).await;
    let second = saved_printer(&workshop, 10002).await;
    let position = json!({"kind":"printer","printer_id":first,"position":"T0"});
    let reviewed_position = json!({"kind":"printer","printer_id":second,"position":"T0"});
    let other_position = json!({"kind":"printer","printer_id":second,"position":"T1"});
    let occupant = add(&workshop, part("Installed", reviewed_position.clone())).await;
    let different_part = add(
        &workshop,
        part("Different part, same revision", position.clone()),
    )
    .await;
    let mover = add(&workshop, part("Spare", holding())).await;
    let installed = detail(&workshop, &occupant).await;
    let different_before = detail(&workshop, &different_part).await;
    let spare = detail(&workshop, &mover).await;
    for destination in [&position, &other_position, &holding()] {
        refused(
            replace(&workshop, &mover, 1, destination, &occupant, 1).await,
            StatusCode::CONFLICT,
            "part_position_occupied",
        )
        .await;
    }
    refused(
        replace(&workshop, &occupant, 1, &reviewed_position, &occupant, 1).await,
        StatusCode::CONFLICT,
        "part_position_occupied",
    )
    .await;
    assert_eq!(detail(&workshop, &occupant).await, installed);
    assert_eq!(detail(&workshop, &different_part).await, different_before);
    assert_eq!(detail(&workshop, &mover).await, spare);
}

#[tokio::test]
async fn a_stock_editor_without_the_printer_grant_cannot_displace_its_part() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let occupant = add(&workshop, part("Installed", position.clone())).await;
    workshop.identity.admin.store(false, Ordering::SeqCst);
    let mover = add(&workshop, part("Spare", holding())).await;
    let installed = detail(&workshop, &occupant).await;
    let spare = detail(&workshop, &mover).await;
    assert_eq!(
        replace(&workshop, &mover, 1, &position, &occupant, 1)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(detail(&workshop, &occupant).await, installed);
    assert_eq!(detail(&workshop, &mover).await, spare);
}

#[tokio::test]
async fn if_fitting_history_fails_the_displacement_and_both_updates_roll_back() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let occupant = add(&workshop, part("Installed", position.clone())).await;
    let mover = add(&workshop, part("Spare", holding())).await;
    let installed = detail(&workshop, &occupant).await;
    let spare = detail(&workshop, &mover).await;
    refuse_fitting_history(&workshop._db.pool, true).await;
    assert_eq!(
        replace(&workshop, &mover, 1, &position, &occupant, 1)
            .await
            .status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(detail(&workshop, &occupant).await, installed);
    assert_eq!(detail(&workshop, &mover).await, spare);

    refuse_fitting_history(&workshop._db.pool, false).await;
    assert_eq!(
        replace(&workshop, &mover, 1, &position, &occupant, 1)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        detail(&workshop, &occupant).await["part"]["place"],
        holding()
    );
    assert_eq!(detail(&workshop, &mover).await["part"]["place"], position);
}

async fn refuse_fitting_history(pool: &Pool, active: bool) {
    match pool {
        Pool::Postgres(pool) => {
            let statement = if active {
                "alter table printer_individual_part_moves add constraint refuse_fitting_history \
                 check (part_revision = 1 or destination ->> 'kind' <> 'printer')"
            } else {
                "alter table printer_individual_part_moves drop constraint refuse_fitting_history"
            };
            sqlx::query(sqlx::AssertSqlSafe(statement))
                .execute(pool)
                .await
                .unwrap();
        }
        Pool::Sqlite(pool) => {
            let statement = if active {
                "create trigger refuse_fitting_history before insert on printer_individual_part_moves \
                 when new.destination ->> 'kind' = 'printer' \
                 begin select raise(abort, 'injected fitting history failure'); end"
            } else {
                "drop trigger refuse_fitting_history"
            };
            sqlx::query(sqlx::AssertSqlSafe(statement))
                .execute(pool)
                .await
                .unwrap();
        }
    }
}

#[tokio::test]
async fn simultaneous_confirmations_can_displace_only_the_reviewed_occupant_once() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = printer(&workshop).await;
    let position = json!({"kind":"printer","printer_id":id,"position":"T0"});
    let occupant = add(&workshop, part("Installed", position.clone())).await;
    let first = add(&workshop, part("Spare A", holding())).await;
    let second = add(&workshop, part("Spare B", holding())).await;
    let (a, b) = tokio::join!(
        replace(&workshop, &first, 1, &position, &occupant, 1),
        replace(&workshop, &second, 1, &position, &occupant, 1),
    );
    let (accepted, rejected, winner, loser) = if a.status() == StatusCode::NO_CONTENT {
        (a, b, first, second)
    } else {
        (b, a, second, first)
    };
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
    refused(rejected, StatusCode::CONFLICT, "part_position_occupied").await;
    assert_eq!(detail(&workshop, &winner).await["part"]["place"], position);
    let returned = detail(&workshop, &occupant).await;
    assert_eq!(returned["part"]["place"], holding());
    assert_eq!(returned["history"].as_array().unwrap().len(), 2);
    let unchanged = detail(&workshop, &loser).await;
    assert_eq!(unchanged["part"]["place"], holding());
    assert_eq!(unchanged["history"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn crossing_replacements_between_printers_commit_only_one_pair_of_moves() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let first = printer(&workshop).await;
    let second = saved_printer(&workshop, 10002).await;
    let left = json!({"kind":"printer","printer_id":first,"position":"T0"});
    let right = json!({"kind":"printer","printer_id":second,"position":"T0"});
    let a = add(&workshop, part("Part A", left.clone())).await;
    let b = add(&workshop, part("Part B", right.clone())).await;
    let (to_right, to_left) = tokio::join!(
        replace(&workshop, &a, 1, &right, &b, 1),
        replace(&workshop, &b, 1, &left, &a, 1)
    );
    let (accepted, rejected, fitted, returned, destination) =
        if to_right.status() == StatusCode::NO_CONTENT {
            (to_right, to_left, a, b, right)
        } else {
            (to_left, to_right, b, a, left)
        };
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
    refused(rejected, StatusCode::CONFLICT, "part_changed").await;
    let fitted = detail(&workshop, &fitted).await;
    let returned = detail(&workshop, &returned).await;
    assert_eq!(fitted["part"]["place"], destination);
    assert_eq!(returned["part"]["place"], holding());
    assert_eq!(fitted["history"].as_array().unwrap().len(), 2);
    assert_eq!(returned["history"].as_array().unwrap().len(), 2);
}
