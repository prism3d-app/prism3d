use super::*;

#[tokio::test]
async fn prusa_parts_without_a_sku_remain_for_manual_matching() {
    let workshop = Workshop::empty().await;
    workshop
        .add(json!({"name":"Smooth Steel Sheet", "on_hand":1, "seller":"Prusa Research"}))
        .await;
    // This is a synthetic parts-only example with explicit merchant evidence.
    let document = invoice_pdf(&[
        "Receipt",
        "Sold By",
        "Global-e NL B.V",
        "Merchant: Prusa Research",
        "US",
        "Order #",
        "GE-EXAMPLE",
        "Order date",
        "3 March 2026",
        "Item subtotal",
        "Smooth Steel Sheet",
        "1",
        "$ 29.99",
        "$ 29.99",
        "Items Total",
    ]);
    let result = preview(&workshop, "application/octet-stream", document).await;
    assert_eq!(result.status(), StatusCode::OK);
    let reply: Value = result.json().await.unwrap();
    assert_eq!(reply["seller"], "Prusa Research");
    assert_eq!(reply["order_number"], "GE-EXAMPLE");
    assert_eq!(reply["bought_on"], "2026-03-03");
    assert_eq!(reply["lines"][0]["kind"], "review");
    assert_eq!(reply["lines"][0]["net_total"], "29.99");
    assert!(reply["lines"][0]["sku"].is_null());
    assert!(reply["lines"][0]["suggested_item"].is_null());
}
