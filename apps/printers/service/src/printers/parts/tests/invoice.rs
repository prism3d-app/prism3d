use std::fmt::Write;
use std::sync::atomic::Ordering;

use reqwest::multipart::{Form, Part};
use reqwest::{Response, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use super::Workshop;

mod confirm;
mod malformed;
mod prusa;
mod receive;
mod repeat;

const ORDERS: &str = "/invoices/orders";

fn new_line(index: i32, name: &str, ordered: i32, arrived: i32) -> Value {
    json!({
        "index":index, "ordered":ordered, "arrived":arrived, "item":{"kind":"new", "name":name},
    })
}

fn existing_line(index: i32, id: &str, ordered: i32, arrived: i32) -> Value {
    json!({
        "index":index, "ordered":ordered, "arrived":arrived, "item":{"kind":"existing", "id":id},
    })
}

fn choose_order(id: Uuid, lines: Vec<Value>) -> Value {
    json!({ "id":id, "repeat":null, "lines":lines })
}

async fn upload(workshop: &Workshop, pdf: Vec<u8>, selection: &Value, csrf: bool) -> Response {
    let form = Form::new()
        .part("file", Part::bytes(pdf).file_name("parts.pdf"))
        .text("selection", selection.to_string());
    let request = workshop
        .client
        .post(format!("{}/supplies/invoices/confirm", workshop.address))
        .multipart(form);
    let request = if csrf {
        request.header("X-Prism3D-Parts-Invoice", "confirm")
    } else {
        request
    };
    request.send().await.unwrap()
}

async fn confirm(workshop: &Workshop, selection: &Value) -> Response {
    upload(workshop, invoice_pdf(BAMBU), selection, true).await
}

async fn assert_code(reply: Response, status: StatusCode, code: &str) -> Value {
    assert_eq!(reply.status(), status);
    let value = reply.json::<Value>().await.unwrap();
    assert_eq!(value["code"], code);
    value
}

fn changed_pdf(from: &str, to: &str) -> Vec<u8> {
    let runs: Vec<_> = BAMBU
        .iter()
        .map(|&run| if run == from { to } else { run })
        .collect();
    invoice_pdf(&runs)
}

async fn preview(workshop: &Workshop, kind: &str, data: Vec<u8>) -> Response {
    workshop
        .client
        .post(format!("{}/supplies/invoices/review", workshop.address))
        .header("content-type", kind)
        .body(data)
        .send()
        .await
        .unwrap()
}

async fn review(workshop: &Workshop) -> Value {
    let reply = preview(workshop, "application/octet-stream", invoice_pdf(BAMBU)).await;
    assert_eq!(reply.status(), StatusCode::OK);
    assert_eq!(reply.headers()["cache-control"], "private, no-store");
    reply.json().await.unwrap()
}

#[tokio::test]
async fn preview_preserves_purchase_evidence_without_changing_stock() {
    let workshop = Workshop::empty().await;
    let nozzle = workshop
        .add(json!({
            "name":"Hardened Steel Nozzle 0.4mm","on_hand":1,"part_number":"FAP-EXAMPLE","seller":"Bambu Lab",
        }))
        .await;
    let stock = workshop.read("").await;
    let reply = review(&workshop).await;
    assert_eq!(reply["vendor"], "bambu_lab");
    assert_eq!(reply["seller"], "Bambu Lab");
    assert_eq!(reply["order_number"], "us-review-fixture");
    assert_eq!(reply["bought_on"], "2026-12-14");
    assert_eq!(reply["currency"], "USD");
    assert_eq!(
        reply["lines"],
        json!([
            {
                "index":0, "name":"PLA Basic", "variant":"Red (10200) / Refill / 1kg",
                "sku":"A00-R0-1.75-1000-SPLFREE", "quantity":3, "net_total":"39.97",
                "kind":"excluded", "reason":"filament",
            },
            {
                "index":1, "name":"Hardened Steel Nozzle", "variant":"0.4mm",
                "sku":"FAP-EXAMPLE", "quantity":2, "net_total":"29.98",
                "kind":"review", "suggested_item":nozzle, "check_pack_count":false,
            },
            {
                "index":2, "name":"Lubricant Grease 3-pack", "variant":null,
                "sku":"GREASE-EXAMPLE", "quantity":2, "net_total":"6.5",
                "kind":"review", "suggested_item":null, "check_pack_count":true,
            },
            {
                "index":3, "name":"Bambu Lab P1S Combo", "variant":null,
                "sku":"PRINTER-EXAMPLE", "quantity":1, "net_total":"399",
                "kind":"excluded", "reason":"equipment",
            },
            {
                "index":4, "name":"Shipping fee", "variant":null,
                "sku":"FEE-EXAMPLE", "quantity":1, "net_total":"9",
                "kind":"excluded", "reason":"fee",
            }
        ]),
    );
    // The response contains only the five purchase fields, the reviewed lines and repeat hint.
    assert_eq!(reply["repeat"], Value::Null);
    assert_eq!(reply.as_object().unwrap().len(), 7);
    assert_eq!(workshop.read("").await, stock);
    assert_eq!(workshop.read(ORDERS).await, json!({"orders":[]}));
    assert_eq!(
        workshop.read(&format!("/{nozzle}")).await["history"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn preview_does_not_choose_a_different_variant_or_a_duplicate_stock_item() {
    let workshop = Workshop::empty().await;
    workshop.add(json!({
        "name":"Hardened Steel Nozzle 0.6mm","on_hand":1,"part_number":"FAP-EXAMPLE","seller":"Bambu Lab",
    })).await;
    workshop.add(json!({
        "name":"Hardened Steel Nozzle 0.4mm","on_hand":1,"part_number":"FAP-EXAMPLE","seller":"Another Shop",
    })).await;
    assert!(review(&workshop).await["lines"][1]["suggested_item"].is_null());
    for _ in 0..2 {
        workshop.add(json!({
            "name":"Hardened Steel Nozzle 0.4mm","on_hand":1,"part_number":"FAP-EXAMPLE","seller":"Bambu Lab",
        })).await;
    }
    assert!(review(&workshop).await["lines"][1]["suggested_item"].is_null());
}

#[tokio::test]
async fn preview_refuses_unreadable_wrong_type_and_unverified_uploads() {
    let workshop = Workshop::empty().await;
    let wrong = preview(&workshop, "multipart/form-data", invoice_pdf(BAMBU)).await;
    assert_eq!(wrong.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    for (bytes, code) in [
        (b"plain text".to_vec(), "invoice_pdf_required"),
        (b"%PDF-1.7\nbroken".to_vec(), "unreadable_invoice"),
        (
            invoice_pdf(&["Purchases", "Another vendor"]),
            "unsupported_invoice",
        ),
    ] {
        let reply = preview(&workshop, "application/octet-stream", bytes).await;
        assert_eq!(reply.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(reply.json::<Value>().await.unwrap()["code"], code);
    }
    let too_large = vec![b'x'; filament::invoice::MAX_FILE + 1];
    assert_eq!(
        preview(&workshop, "application/octet-stream", too_large)
            .await
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    workshop.identity.denied.store(true, Ordering::SeqCst);
    let denied = preview(&workshop, "application/octet-stream", invoice_pdf(BAMBU)).await;
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn preview_excludes_exact_equipment_aliases_without_excluding_their_spares() {
    let workshop = Workshop::empty().await;
    for (label, expected) in [
        ("P1S Combo", "excluded"),
        ("Original Prusa MK4S kit", "excluded"),
        ("P1S Carbon Filter", "review"),
        ("Original Prusa MK4S Nozzle Adapter", "review"),
    ] {
        let pdf = changed_pdf("Bambu Lab P1S Combo", label);
        let reply = preview(&workshop, "application/octet-stream", pdf).await;
        assert_eq!(reply.status(), StatusCode::OK);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["lines"][3]["kind"],
            expected
        );
    }
}

// Fictional text runs on a one-page PDF, matching the vendor table layout.
const BAMBU: &[&str] = &[
    "Items",
    "Qty",
    "Price(excl.tax)",
    "Items",
    "SubTotal",
    "PLA Basic",
    "SKU: A00-R0-1.75-1000-",
    "SPLFREE",
    "Variant: Red (10200) / Refill /",
    "1kg",
    "3",
    "$14.99",
    "$5.00",
    "OHIO(6%)",
    "$2.40",
    "$39.97",
    "Hardened Steel Nozzle",
    "SKU: FAP-EXAMPLE",
    "Variant: 0.4mm",
    "2",
    "$14.99",
    "OHIO(6%)",
    "$1.80",
    "$29.98",
    "Lubricant Grease 3-pack",
    "SKU: GREASE-EXAMPLE",
    "2",
    "$3.25",
    "OHIO(6%)",
    "$0.39",
    "$6.50",
    "Bambu Lab P1S Combo",
    "SKU: PRINTER-EXAMPLE",
    "1",
    "$399.00",
    "OHIO(6%)",
    "$23.94",
    "$399.00",
    "Shipping fee",
    "SKU: FEE-EXAMPLE",
    "1",
    "$9.00",
    "OHIO(6%)",
    "$0.54",
    "$9.00",
    "INVOICE",
    "INVOICE TO",
    "private-fixture@example.invalid",
    "Bambu Lab US",
    "BAMBULAB USA INC",
    "us.store.bambulab.com",
    "Invoice Number:",
    "BBLUS-FIXTURE",
    "Order Number:",
    "us-review-fixture",
    "Invoice Date: 2026-12-14",
    "Items Subtotal",
    "$484.45",
];

fn invoice_pdf(runs: &[&str]) -> Vec<u8> {
    let mut content = String::new();
    for (line, run) in runs.iter().enumerate() {
        let escaped = run
            .replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)");
        writeln!(
            content,
            "BT /F1 8 Tf 40 {} Td ({escaped}) Tj ET",
            820 - 10 * line
        )
        .unwrap();
    }
    let stream = format!(
        "<< /Length {} >>\nstream\n{content}endstream",
        content.len()
    );
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
        stream.as_str(),
    ];
    let mut pdf = String::from("%PDF-1.7\n");
    let mut offsets = Vec::new();
    for (index, object) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        writeln!(pdf, "{} 0 obj\n{object}\nendobj", index + 1).unwrap();
    }
    let xref = pdf.len();
    pdf.push_str("xref\n0 6\n0000000000 65535 f \n");
    for offset in offsets {
        writeln!(pdf, "{offset:010} 00000 n ").unwrap();
    }
    writeln!(
        pdf,
        "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF"
    )
    .unwrap();
    pdf.into_bytes()
}
