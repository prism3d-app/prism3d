use super::*;

async fn submit_form(workshop: &Workshop, form: Form) -> Response {
    workshop
        .client
        .post(format!("{}/supplies/invoices/confirm", workshop.address))
        .header("X-Prism3D-Parts-Invoice", "confirm")
        .multipart(form)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn malformed_duplicate_or_oversize_upload_fields_do_not_create_a_purchase() {
    let workshop = Workshop::empty().await;
    for form in [
        Form::new().text("selection", "invalid JSON"),
        Form::new()
            .text("selection", "{}")
            .text("notes", "unexpected field"),
        Form::new()
            .part("file", Part::bytes(invoice_pdf(BAMBU)))
            .part("file", Part::bytes(invoice_pdf(BAMBU))),
    ] {
        assert_code(
            submit_form(&workshop, form).await,
            StatusCode::UNPROCESSABLE_ENTITY,
            "invoice_selection",
        )
        .await;
    }
    let oversized = Form::new().part(
        "file",
        Part::bytes(vec![b'x'; filament::invoice::MAX_FILE + 1]),
    );
    assert_eq!(
        submit_form(&workshop, oversized).await.status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    assert_eq!(workshop.read("").await["items"], json!([]));
}

#[tokio::test]
async fn an_acknowledged_order_from_a_different_invoice_does_not_allow_an_import() {
    let workshop = Workshop::empty().await;
    let id = Uuid::new_v4();
    let original = choose_order(id, vec![new_line(1, "Nozzle", 1, 0)]);
    assert_eq!(
        confirm(&workshop, &original).await.status(),
        StatusCode::CREATED
    );

    let mut selection = choose_order(Uuid::new_v4(), vec![new_line(1, "Other nozzle", 1, 1)]);
    selection["repeat"] = json!(id);
    let other = changed_pdf("us-review-fixture", "us-another-order");
    assert_code(
        upload(&workshop, other, &selection, true).await,
        StatusCode::CONFLICT,
        "invoice_repeat_changed",
    )
    .await;
    assert_eq!(
        workshop.read("").await["items"].as_array().unwrap().len(),
        1
    );
}
