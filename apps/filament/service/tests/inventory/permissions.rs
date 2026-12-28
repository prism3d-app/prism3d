//! The private fixture router accepts only a complete, unambiguous Host decision.
use crate::support::{BASIC_RED, service, workshop_client};
use reqwest::{Client, Method};
use serde_json::json;

#[tokio::test]
async fn missing_obsolete_or_ambiguous_identity_never_admits_a_read_or_write() {
    let backend = service().await;
    let client = Client::new();
    let role = "x-prism3d-role";
    let profile = "x-prism3d-profile";
    let id = uuid::Uuid::new_v4().to_string();
    let places = backend.url("/api/filament/places");
    let shelf = json!({"kind":"shelf","name":"Studio"});
    for method in [Method::GET, Method::POST] {
        let request = || client.request(method.clone(), &places).json(&shelf);
        for attempt in [
            request(),
            request().header(role, "admin"),
            request().header(profile, &id),
            request().header(role, "guest"),
            request().header(role, "guest").header(profile, &id),
            request().header(role, "member").header(profile, &id),
            request().header(role, "owner").header(profile, &id),
            request().header(role, "user").header(profile, "invalid"),
            request()
                .header(role, "user")
                .header(role, "admin")
                .header(profile, &id),
            request()
                .header(role, "admin")
                .header(profile, &id)
                .header(profile, &id),
        ] {
            assert_eq!(attempt.send().await.unwrap().status(), 401);
        }
    }
    assert_eq!(
        backend.get("/api/filament/places").await["places"],
        json!([])
    );
}

#[tokio::test]
async fn users_maintain_shared_stock_including_purchase_and_edit_details() {
    let service = service().await.with_client(workshop_client("user"));
    let code = service
        .add(json!({
            "color_id":BASIC_RED,"starting_weight_grams":1000,"bought_as":"spool",
            "empty_spool_weight_grams":145, "seller":"Merchant", "order_number":"Order",
            "lot":"Lot", "notes":"Notes", "price":23.47, "currency":"USD"
        }))
        .await;
    let run = json!({
        "place": null, "spools": [code], "temperature_celsius": 50, "hours": 8,
        "started_at": "2025-01-02T12:00:23.471Z", "notes": "Drying notes"
    });
    assert_eq!(service.post("/api/filament/drying", run).await.0, 201);
    let spool = service.get(&format!("/api/filament/spools/{code}")).await;
    assert_eq!(spool["drying"][0]["notes"], "Drying notes");
    assert_eq!(spool["lot"], "Lot");
    assert_eq!(spool["bought_as"], "spool");
    assert_eq!(spool["price"], "23.47");
    assert_eq!(spool["currency"], "USD");
    assert_eq!(spool["order_number"], "Order");
    let list = service.get("/api/filament/spools").await;
    assert_eq!(list["groups"][0]["spools"][0]["seller"], "Merchant");
}

#[tokio::test]
async fn private_stock_and_settings_are_not_cached_for_the_next_visitor() {
    let service = service().await;
    for (role, path) in [("user", "spools"), ("admin", "clients")] {
        let response = workshop_client(role)
            .get(service.url(&format!("/api/filament/{path}")))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
    }
}

#[tokio::test]
async fn only_admins_manage_workshop_settings() {
    let service = service().await;
    let signed_out = Client::new();
    let user = workshop_client("user");
    for (method, path) in [
        (Method::GET, "trusted-proxies"),
        (Method::GET, "tailscale"),
        (Method::GET, "clients"),
        (Method::POST, "spoolman/addresses"),
        (Method::PUT, "place-climate/ABC"),
    ] {
        for (client, expected) in [(&signed_out, 401), (&user, 403)] {
            let url = service.url(&format!("/api/filament/{path}"));
            let request = client.request(method.clone(), url);
            assert_eq!(request.send().await.unwrap().status(), expected);
        }
    }
}
