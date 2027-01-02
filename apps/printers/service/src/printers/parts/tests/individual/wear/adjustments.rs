use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use super::{Jobs, Workshop, add_fitted, observe, workshop};
use crate::printers::parts::tests::individual::{
    LIST, add, detail, holding, move_part, part, printer,
};

async fn write(workshop: &Workshop, part: &str, body: Value) -> reqwest::Response {
    workshop
        .request_at(Method::POST, &format!("{LIST}/{part}/wear"), Some(body))
        .await
}

#[tokio::test]
async fn marking_worn_keeps_the_fitting_and_a_correction_lowers_only_the_displayed_total() {
    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let part = add_fitted(&workshop, machine, "nozzle", "T1").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    observe(&mut jobs, pool, "1", "printing", 2.0).await;
    let updated = write(&workshop, &part, json!({"kind":"mark_worn","revision":1})).await;
    assert_eq!(updated.status(), StatusCode::NO_CONTENT);
    observe(&mut jobs, pool, "1", "complete", 7.0).await;
    let worn = detail(&workshop, &part).await;
    assert_eq!(worn["part"]["worn"], true);
    assert_eq!(worn["wear"]["print_ms"], 5000);
    assert_eq!(
        worn["history"][0]["wear_change"],
        json!({"kind":"marked_worn"})
    );
    let list = workshop.read_at(LIST).await;
    assert_eq!(list[0]["worn"], true);
    let unchanged = write(&workshop, &part, json!({"kind":"mark_worn","revision":2})).await;
    assert_eq!(unchanged.status(), StatusCode::NO_CONTENT);

    // The second job was still open at the correction, so its eventual
    // contribution belongs after the baseline even though it started earlier.
    observe(&mut jobs, pool, "2", "printing", 1.0).await;
    let correction = json!({
        "kind":"correct","revision":2,"expected":worn["wear"],"totals":{
            "print_ms":1000,"prints":null,"planned_filament_mg":null,"planned_abrasive_filament_mm":0
        }
    });
    let mut stale = correction.clone();
    stale["expected"]["print_ms"] = json!(4000);
    assert_eq!(
        write(&workshop, &part, stale).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        write(&workshop, &part, correction.clone()).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        write(&workshop, &part, correction).await.status(),
        StatusCode::CONFLICT
    );
    let corrected = detail(&workshop, &part).await;
    assert_eq!(corrected["wear"]["print_ms"], 1000);
    assert_eq!(corrected["wear"]["planned_abrasive_filament_mm"], 0);
    assert_eq!(
        corrected["history"][0]["wear_change"]["previous"]["print_ms"],
        5000
    );
    assert_eq!(
        corrected["history"][0]["wear_change"]["totals"]["print_ms"],
        1000
    );
    assert_eq!(corrected["part"]["worn"], true);

    observe(&mut jobs, pool, "2", "complete", 4.0).await;
    let list = workshop.read_at(LIST).await;
    assert_eq!(list[0]["wear"]["print_ms"], 4000);
    assert_eq!(detail(&workshop, &part).await["wear"], list[0]["wear"]);
}

#[tokio::test]
async fn corrections_use_the_same_fitting_permission_and_reject_unrelated_or_negative_values() {
    use std::sync::atomic::Ordering;

    let workshop = workshop().await;
    let machine = printer(&workshop).await;
    let part = add_fitted(&workshop, machine, "plate", "Bed").await;
    workshop.identity.admin.store(false, Ordering::SeqCst);
    let denied = write(&workshop, &part, json!({"kind":"mark_worn","revision":1})).await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    workshop.identity.admin.store(true, Ordering::SeqCst);
    for (prints, filament) in [(0_i64, Some(10_i64)), (-1, None)] {
        let invalid = write(&workshop, &part, json!({
            "kind":"correct", "revision":1,
            "expected":{"print_ms":null,"prints":null,"planned_filament_mg":null,"planned_abrasive_filament_mm":null},
            "totals":{
                "print_ms":null,"prints":prints,"planned_filament_mg":filament,"planned_abrasive_filament_mm":null
            }
        })).await;
        assert_eq!(invalid.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }
    let unchanged = detail(&workshop, &part).await;
    assert_eq!(unchanged["history"].as_array().unwrap().len(), 1);
    assert_eq!(unchanged["part"]["worn"], false);
    assert_eq!(unchanged["wear"]["prints"], Value::Null);
}

#[tokio::test]
async fn unchanged_corrections_do_not_revise_the_part_and_retired_parts_cannot_be_marked() {
    let workshop = workshop().await;
    let id = add(&workshop, part("Spare nozzle", holding())).await;
    let initial = detail(&workshop, &id).await;
    let unchanged = write(
        &workshop,
        &id,
        json!({
            "kind":"correct","revision":1,"expected":initial["wear"],"totals":initial["wear"]
        }),
    )
    .await;
    assert_eq!(unchanged.status(), StatusCode::NO_CONTENT);
    assert_eq!(detail(&workshop, &id).await, initial);

    let retired = move_part(&workshop, &id, 1, json!({"kind":"retired"})).await;
    assert_eq!(retired.status(), StatusCode::NO_CONTENT);
    let refused = write(&workshop, &id, json!({"kind":"mark_worn","revision":2})).await;
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    assert_eq!(
        refused.json::<Value>().await.unwrap()["code"],
        "part_retired"
    );
    let state = detail(&workshop, &id).await;
    assert_eq!(state["part"]["worn"], false);
    assert_eq!(state["history"].as_array().unwrap().len(), 2);
}
