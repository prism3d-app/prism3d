use std::sync::atomic::Ordering;

use reqwest::{Method, StatusCode};
use serde_json::json;

use super::{Workshop, add, holding, move_part, part, printer, saved_printer};

const FITTED: &str = "/parts/fitted";

#[tokio::test]
async fn the_fitted_read_follows_the_current_place_and_excludes_purchase_and_stock() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let atlas = printer(&workshop).await;
    let other = saved_printer(&workshop, 10002).await;
    let fit = |printer_id, position| json!({"kind":"printer","printer_id":printer_id,"position":position});
    let _spare = add(&workshop, part("Stock nozzle", holding())).await;
    let mut draft = part("Hardened nozzle", fit(atlas, "Left toolhead"));
    draft["details"]["purchase"] = json!({"seller":"Example Tools"});
    let nozzle = add(&workshop, draft).await;
    let mut draft = part("Textured plate", fit(other, "Bed"));
    draft["details"]["kind"] = json!("plate");
    let _plate = add(&workshop, draft).await;

    workshop.identity.admin.store(false, Ordering::SeqCst);
    assert_eq!(
        workshop.read_at(FITTED).await,
        json!([
            {"printer_id":atlas,"position":"Left toolhead","kind":"nozzle","name":"Hardened nozzle"},
            {"printer_id":other,"position":"Bed","kind":"plate","name":"Textured plate"}
        ])
    );
    workshop.identity.admin.store(true, Ordering::SeqCst);
    assert_eq!(
        move_part(&workshop, &nozzle, 1, holding()).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workshop.read_at(FITTED).await,
        json!([{"printer_id":other,"position":"Bed","kind":"plate","name":"Textured plate"}])
    );
}

#[tokio::test]
async fn the_fitted_read_requires_a_session() {
    let workshop = Workshop::empty().await;
    workshop.identity.denied.store(true, Ordering::SeqCst);
    let response = workshop.request_at(Method::GET, FITTED, None).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}
