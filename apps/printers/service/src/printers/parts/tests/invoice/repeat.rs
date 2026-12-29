use chrono::{DateTime, Utc};

use super::*;

#[tokio::test]
async fn concurrent_confirmations_require_acknowledging_the_latest_import_for_the_same_order() {
    let workshop = Workshop::empty().await;
    let first = choose_order(Uuid::new_v4(), vec![new_line(1, "Nozzle", 2, 1)]);
    let second = choose_order(Uuid::new_v4(), vec![new_line(2, "Grease", 6, 0)]);
    let changed = changed_pdf("BBLUS-FIXTURE", "BBLUS-FIXTURE-REISSUED");
    let (a, b) = tokio::join!(
        confirm(&workshop, &first),
        upload(&workshop, changed.clone(), &second, true),
    );
    let (accepted, warning, mut repeat, pdf) = if a.status() == StatusCode::CREATED {
        (a, b, second, changed)
    } else {
        (b, a, first, invoice_pdf(BAMBU))
    };
    assert_eq!(accepted.status(), StatusCode::CREATED);
    let accepted = accepted.json::<Value>().await.unwrap();
    let warning = assert_code(warning, StatusCode::CONFLICT, "repeat_invoice").await;
    assert_eq!(warning["repeat"]["id"], accepted["id"]);
    let timestamp: DateTime<Utc> = warning["repeat"]["added_on"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        warning,
        json!({"code":"repeat_invoice","repeat":{"id":accepted["id"],"added_on":timestamp}}),
    );
    assert_eq!(review(&workshop).await["repeat"], warning["repeat"]);
    assert_eq!(
        workshop.read("").await["items"].as_array().unwrap().len(),
        1
    );

    repeat["repeat"] = accepted["id"].clone();
    let mut racing = choose_order(Uuid::new_v4(), vec![new_line(2, "More grease", 6, 0)]);
    racing["repeat"] = accepted["id"].clone();
    let (a, b) = tokio::join!(
        upload(&workshop, pdf, &repeat, true),
        confirm(&workshop, &racing),
    );
    let (accepted, warning) = if a.status() == StatusCode::CREATED {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(accepted.status(), StatusCode::CREATED);
    let accepted = accepted.json::<Value>().await.unwrap();
    let warning = assert_code(warning, StatusCode::CONFLICT, "repeat_invoice").await;
    assert_eq!(warning["repeat"]["id"], accepted["id"]);
    assert_eq!(review(&workshop).await["repeat"], warning["repeat"]);
    assert_eq!(
        workshop.read("").await["items"].as_array().unwrap().len(),
        2
    );
}

#[tokio::test]
async fn confirmation_id_replays_only_the_original_file_and_selection_even_after_receiving() {
    let workshop = Workshop::empty().await;
    let id = Uuid::new_v4();
    let input = choose_order(id, vec![new_line(1, "Nozzle", 2, 1)]);
    let (a, b) = tokio::join!(confirm(&workshop, &input), confirm(&workshop, &input));
    assert_eq!(
        [a.status(), b.status()]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
        [StatusCode::OK, StatusCode::CREATED].into_iter().collect(),
    );
    for reply in [a, b] {
        assert_eq!(reply.json::<Value>().await.unwrap(), json!({"id":id}));
    }
    let stock = workshop.read("").await;
    assert_eq!(stock["items"].as_array().unwrap().len(), 1);
    assert_eq!(stock["items"][0]["on_hand"], 1);

    let result =
        super::receive::receive(&workshop, id, 1, vec![json!({"index":1,"quantity":1})]).await;
    assert_eq!(result.status(), StatusCode::NO_CONTENT);
    assert_eq!(confirm(&workshop, &input).await.status(), StatusCode::OK);
    let changed = choose_order(id, vec![new_line(1, "Nozzle", 2, 2)]);
    for reply in [
        confirm(&workshop, &changed).await,
        upload(
            &workshop,
            changed_pdf("BBLUS-FIXTURE", "BBLUS-CHANGED"),
            &input,
            true,
        )
        .await,
    ] {
        assert_code(reply, StatusCode::CONFLICT, "invoice_id_reused").await;
    }
    assert_eq!(workshop.read("").await["items"][0]["on_hand"], 2);
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    assert_eq!(review(&workshop).await["repeat"]["id"], json!(id));
}

#[tokio::test]
async fn without_an_order_number_only_exact_file_repeats_are_flagged() {
    let workshop = Workshop::empty().await;
    let without_number: Vec<_> = BAMBU
        .iter()
        .copied()
        .filter(|line| {
            !matches!(
                *line,
                "Order Number:" | "us-review-fixture" | "Invoice Date: 2026-12-14"
            )
        })
        .collect();
    let pdf = invoice_pdf(&without_number);
    let id = Uuid::new_v4();
    let input = choose_order(id, vec![new_line(1, "Nozzle", 1, 0)]);
    let accepted = upload(&workshop, pdf.clone(), &input, true).await;
    assert_eq!(accepted.status(), StatusCode::CREATED);
    let orders = workshop.read(ORDERS).await;
    assert_eq!(orders["orders"][0]["order_number"], Value::Null);
    assert_eq!(orders["orders"][0]["bought_on"], Value::Null);
    let again = choose_order(Uuid::new_v4(), vec![new_line(1, "More nozzles", 1, 0)]);
    let previewed = preview(&workshop, "application/octet-stream", pdf.clone()).await;
    assert_eq!(previewed.status(), StatusCode::OK);
    assert_eq!(
        previewed.json::<Value>().await.unwrap()["repeat"]["id"],
        json!(id)
    );
    let duplicate = upload(&workshop, pdf, &again, true).await;
    let warning = assert_code(duplicate, StatusCode::CONFLICT, "repeat_invoice").await;
    assert_eq!(warning["repeat"]["id"], json!(id));

    let different: Vec<_> = without_number
        .iter()
        .copied()
        .map(|line| {
            if line == "BBLUS-FIXTURE" {
                "BBLUS-CHANGED"
            } else {
                line
            }
        })
        .collect();
    let distinct = upload(&workshop, invoice_pdf(&different), &again, true).await;
    assert_eq!(distinct.status(), StatusCode::CREATED);
    assert_eq!(
        workshop.read(ORDERS).await["orders"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn concurrent_conflicting_requests_with_one_id_cannot_create_two_orders() {
    let workshop = Workshop::empty().await;
    let id = Uuid::new_v4();
    let input = choose_order(id, vec![new_line(1, "Nozzle", 2, 1)]);
    let changed = changed_pdf("us-review-fixture", "us-distinct-order");
    let (a, b) = tokio::join!(
        confirm(&workshop, &input),
        upload(&workshop, changed, &input, true),
    );
    let (accepted, rejected) = if a.status() == StatusCode::CREATED {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(accepted.status(), StatusCode::CREATED);
    assert_code(rejected, StatusCode::CONFLICT, "invoice_id_reused").await;
    assert_eq!(
        workshop.read(ORDERS).await["orders"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        workshop.read("").await["items"].as_array().unwrap().len(),
        1
    );
}
