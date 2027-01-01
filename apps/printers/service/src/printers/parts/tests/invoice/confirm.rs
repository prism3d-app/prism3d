use reqwest::Method;
use sea_query::{Expr, ExprTrait, Query};

use crate::database::query_pool;

use super::*;

#[tokio::test]
async fn confirmed_order_keeps_printed_purchase_evidence_and_separates_arrivals_from_ordered_units()
{
    let workshop = Workshop::empty().await;
    let id = Uuid::new_v4();
    let nozzle = workshop
        .add(json!({"name":"Nozzle 0.4 mm","on_hand":3}))
        .await;
    let input = choose_order(
        id,
        vec![
            existing_line(1, &nozzle, 2, 2),
            new_line(2, "Grease tube", 6, 0),
        ],
    );
    let saved = confirm(&workshop, &input).await;
    assert_eq!(saved.status(), StatusCode::CREATED);
    assert_eq!(saved.json::<Value>().await.unwrap(), json!({"id":id}));

    let items = workshop.read("").await;
    let grease = &items["items"][0];
    assert_eq!(grease["name"], "Grease tube");
    assert_eq!(grease["on_hand"], 0);
    assert_eq!(grease["seller"], "Bambu Lab");
    assert_eq!(grease["part_number"], "GREASE-EXAMPLE");
    assert_eq!(
        workshop.read(ORDERS).await,
        json!({"orders":[{
            "id":id, "revision":1, "seller":"Bambu Lab", "order_number":"us-review-fixture",
            "bought_on":"2026-12-14", "lines":[
                {"index":1, "item_id":nozzle, "name":"Nozzle 0.4 mm", "ordered":2, "received":2},
                {"index":2, "item_id":grease["id"], "name":"Grease tube", "ordered":6, "received":0},
            ],
        }]}),
    );
    let nozzle_detail = workshop.read(&format!("/{nozzle}")).await;
    assert_eq!(nozzle_detail["item"]["on_hand"], 5);
    assert_eq!(nozzle_detail["history"][0]["kind"], "receipt");
    assert_eq!(
        nozzle_detail["history"][0]["author_id"],
        Uuid::nil().to_string()
    );
    assert_eq!(nozzle_detail["history"][0]["previous_count"], 3);
    assert_printed_evidence(&workshop).await;
}

async fn assert_printed_evidence(workshop: &Workshop) {
    let pool = &workshop._db.pool;
    let orders = "printer_supply_orders";
    let lines = "printer_supply_order_lines";
    let query = Query::select()
        .columns(
            [
                "line_index",
                "printed_quantity",
                "sku",
                "variant",
                "net_total",
            ]
            .map(|c| (lines, c)),
        )
        .columns(["currency", "author_id"].map(|c| (orders, c)))
        .from(lines)
        .inner_join(
            orders,
            Expr::col((lines, "order_id")).equals((orders, "id")),
        )
        .order_by((lines, "line_index"), sea_query::Order::Asc)
        .take();
    #[derive(Debug, PartialEq, sqlx::FromRow)]
    struct Evidence {
        line_index: i32,
        printed_quantity: i64,
        sku: String,
        variant: Option<String>,
        net_total: String,
        currency: String,
        author_id: Uuid,
    }
    let stored: Vec<Evidence> = query_pool!(pool, query, query_as_with, fetch_all).unwrap();
    assert_eq!(
        stored,
        [
            Evidence {
                line_index: 1,
                printed_quantity: 2,
                sku: "FAP-EXAMPLE".into(),
                variant: Some("0.4mm".into()),
                net_total: "29.98".into(),
                currency: "USD".into(),
                author_id: Uuid::nil(),
            },
            Evidence {
                line_index: 2,
                printed_quantity: 2,
                sku: "GREASE-EXAMPLE".into(),
                variant: None,
                net_total: "6.5".into(),
                currency: "USD".into(),
                author_id: Uuid::nil(),
            },
        ]
    );
}

#[tokio::test]
async fn confirmation_rejects_excluded_or_invalid_lines_without_adding_orders_or_stock() {
    let workshop = Workshop::empty().await;
    let valid = new_line(1, "Nozzle", 2, 1);
    for lines in [
        vec![],
        vec![new_line(0, "PLA", 3, 3)],
        vec![new_line(3, "Printer", 1, 1)],
        vec![new_line(4, "Shipping", 1, 1)],
        vec![new_line(200, "Missing", 1, 0)],
        vec![valid.clone(), valid.clone()],
        vec![new_line(2, "Grease", -1, 0)],
        vec![new_line(2, "Grease", 2, -1)],
        vec![new_line(2, "Grease", 2, 3)],
    ] {
        let input = choose_order(Uuid::new_v4(), lines);
        assert_code(
            confirm(&workshop, &input).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invoice_selection",
        )
        .await;
    }
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    assert_eq!(workshop.read("").await["items"], json!([]));
    assert_eq!(review(&workshop).await["repeat"], Value::Null);
}

#[tokio::test]
async fn stock_overflow_rolls_back_the_import_and_the_same_id_can_be_corrected() {
    let workshop = Workshop::empty().await;
    let id = Uuid::new_v4();
    let full = workshop
        .add(json!({"name":"Grease","on_hand":i32::MAX}))
        .await;
    let before = workshop.read("").await;
    let input = choose_order(
        id,
        vec![new_line(1, "Nozzle", 2, 2), existing_line(2, &full, 1, 1)],
    );
    assert_code(
        confirm(&workshop, &input).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "part_input",
    )
    .await;
    assert_eq!(workshop.read("").await, before);
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    assert_eq!(review(&workshop).await["repeat"], Value::Null);
    let fixed = choose_order(id, vec![new_line(1, "Nozzle", 2, 2)]);
    assert_eq!(
        confirm(&workshop, &fixed).await.status(),
        StatusCode::CREATED
    );
}

#[tokio::test]
async fn multipart_confirmation_requires_the_csrf_header_and_a_verified_signing_session() {
    let workshop = Workshop::empty().await;
    let input = choose_order(Uuid::new_v4(), vec![new_line(1, "Nozzle", 1, 1)]);
    assert_eq!(
        upload(&workshop, invoice_pdf(BAMBU), &input, false)
            .await
            .status(),
        StatusCode::FORBIDDEN,
    );
    workshop
        .identity
        .verified_session
        .store(false, Ordering::SeqCst);
    assert_eq!(
        confirm(&workshop, &input).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(workshop.read("").await["items"], json!([]));
    workshop.identity.denied.store(true, Ordering::SeqCst);
    assert_eq!(
        workshop.request(Method::GET, ORDERS, None).await.status(),
        StatusCode::UNAUTHORIZED
    );
}
