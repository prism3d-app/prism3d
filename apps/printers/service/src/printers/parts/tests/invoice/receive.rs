use reqwest::Method;

use super::*;

pub(super) async fn receive(
    workshop: &Workshop,
    id: Uuid,
    revision: i32,
    lines: Vec<Value>,
) -> Response {
    workshop
        .request(
            Method::POST,
            &format!("{ORDERS}/{id}/receive"),
            Some(json!({"revision":revision,"lines":lines})),
        )
        .await
}

fn line(index: i32, quantity: i32) -> Value {
    json!({"index":index, "quantity":quantity})
}

async fn pending_order(workshop: &Workshop) -> Uuid {
    let id = Uuid::new_v4();
    let input = choose_order(
        id,
        vec![new_line(1, "Nozzle", 2, 1), new_line(2, "Grease", 6, 1)],
    );
    let reply = confirm(workshop, &input).await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    id
}

#[tokio::test]
async fn receiving_a_subset_updates_only_its_stock_once_and_hides_only_fully_received_orders() {
    let workshop = Workshop::empty().await;
    let id = pending_order(&workshop).await;
    let (a, b) = tokio::join!(
        receive(&workshop, id, 1, vec![line(1, 1)]),
        receive(&workshop, id, 1, vec![line(1, 1)]),
    );
    let (accepted, replay) = if a.status() == StatusCode::NO_CONTENT {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
    assert_code(replay, StatusCode::CONFLICT, "order_changed").await;

    let open = workshop.read(ORDERS).await;
    let order = &open["orders"][0];
    assert_eq!(order["revision"], 2);
    assert_eq!(order["lines"][0]["received"], 2);
    assert_eq!(order["lines"][1]["received"], 1);
    let nozzle_path = format!("/{}", order["lines"][0]["item_id"].as_str().unwrap());
    let nozzle = workshop.read(&nozzle_path).await;
    assert_eq!(nozzle["item"]["on_hand"], 2);
    assert_eq!(nozzle["history"].as_array().unwrap().len(), 3);
    assert_eq!(nozzle["history"][0]["kind"], "receipt");
    assert_eq!(nozzle["history"][0]["author_id"], Uuid::nil().to_string());

    let done = receive(&workshop, id, 2, vec![line(2, 5)]).await;
    assert_eq!(done.status(), StatusCode::NO_CONTENT);
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    let grease_path = format!("/{}", order["lines"][1]["item_id"].as_str().unwrap());
    assert_eq!(workshop.read(&grease_path).await["item"]["on_hand"], 6);
    assert_code(
        receive(&workshop, id, 2, vec![line(2, 5)]).await,
        StatusCode::CONFLICT,
        "order_changed",
    )
    .await;
}

#[tokio::test]
async fn invalid_receipt_batches_do_not_move_stock_or_advance_order_revision() {
    let workshop = Workshop::empty().await;
    let id = pending_order(&workshop).await;
    let order = workshop.read(ORDERS).await;
    let stock = workshop.read("").await;
    for lines in [
        vec![],
        vec![line(1, -1)],
        vec![line(1, 0)],
        vec![line(1, 1), line(1, 1)],
        vec![line(1, 1), line(0, 1)],
        vec![line(1, 1), line(2, 6)],
    ] {
        assert_code(
            receive(&workshop, id, 1, lines).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invoice_receipt",
        )
        .await;
    }
    assert_eq!(workshop.read(ORDERS).await, order);
    assert_eq!(workshop.read("").await, stock);
    assert_eq!(
        receive(&workshop, id, 1, vec![line(1, 1)]).await.status(),
        StatusCode::NO_CONTENT,
    );
}
