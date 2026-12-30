//! Direct requests to the standalone host: only its own session proves a person's identity.

use crate::support::{Service, local, public, standalone};
use reqwest::{Client, Method, RequestBuilder, Response};
use serde_json::{Value, json};

const PERMISSIONS: &str = "/api/session/permissions";
const PLACES: &str = "/api/filament/places";
const ADDRESSES: &str = "/api/filament/spoolman/addresses";

async fn expect(request: RequestBuilder, status: u16) -> Response {
    let response = request.send().await.expect("request");
    assert_eq!(response.status(), status, "{}", response.url());
    response
}

async fn private(request: RequestBuilder) -> Value {
    let response = expect(request, 200).await;
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    response.json().await.unwrap()
}

fn forged(request: RequestBuilder, profile: &str) -> RequestBuilder {
    request
        .header("x-prism3d-role", "admin")
        .header("x-prism3d-profile", profile)
}

#[tokio::test]
async fn only_the_cookie_can_grant_access_even_with_duplicate_identity_headers() {
    let (service, person) = local::with_user().await;
    let admin = service.get(PERMISSIONS).await;
    assert_eq!(admin["role"], "admin");
    let id = admin["profile"].as_str().unwrap();
    let signed_out = Client::new();
    let user = person.client(0).await;
    let permissions = service.url(PERMISSIONS);
    let places = service.url(PLACES);
    let body = json!({"name":"Studio","kind":"shelf"});
    let check = service.url("/api/session/profile");
    expect(forged(signed_out.get(&check), id), 401).await;
    let admitted = expect(forged(user.get(&check), id), 204).await;
    assert_eq!(admitted.headers()["x-prism3d-role"], "user");
    assert_eq!(
        admitted.headers()["x-prism3d-profile"],
        person.id.to_string()
    );
    for request in [
        signed_out.post(&places),
        forged(signed_out.post(&places), id),
        forged(forged(signed_out.post(&places), id), id),
    ] {
        expect(request.json(&body), 401).await;
    }
    let stale = forged(user.post(&places), id).header("x-filament-if-profile", id);
    expect(stale.json(&body), 403).await;
    assert_eq!(service.get(PLACES).await["places"], json!([]));
    for request in [
        forged(user.get(&permissions), id),
        forged(user.get(&permissions), id)
            .header("x-prism3d-role", "owner")
            .header("x-prism3d-profile", "bad"),
    ] {
        assert_eq!(
            private(request).await,
            json!({"profile": person.id, "role":"user", "version":0, "printer_ids":null})
        );
    }
    let conflicting = forged(user.post(&places), id)
        .header("x-filament-if-profile", person.id.to_string())
        .header("x-prism3d-role", "owner")
        .header("x-prism3d-profile", "bad");
    expect(conflicting.json(&body), 201).await;
    expect(forged(user.get(service.url(ADDRESSES)), id), 403).await;
    assert_eq!(
        private(user.get(&places)).await["places"][0]["name"],
        "Studio"
    );
}

#[tokio::test]
async fn private_reads_and_streams_need_a_session_and_only_admins_manage_network_access() {
    let (service, person) = local::with_user().await;
    let signed_out = Client::new();
    let user = person.client(0).await;
    let addresses = service.url(ADDRESSES);
    let network = json!({"name":"Test","network":"192.0.2.1"});
    let admin = service.get(PERMISSIONS).await;
    let id = admin["profile"].as_str().unwrap();
    for path in [
        "/api/filament/catalog",
        PLACES,
        "/api/filament/spools",
        "/api/filament/events",
        PERMISSIONS,
    ] {
        let url = service.url(path);
        expect(signed_out.get(&url), 401).await;
        expect(forged(signed_out.get(&url), id), 401).await;
        expect(user.get(&url), 200).await;
    }
    for path in [
        "/api/filament/labels/spools/K7Q2M.png",
        "/api/people",
        "/api/settings/notifications",
        "/api/settings/home-assistant",
        "/api/ai/providers",
        ADDRESSES,
    ] {
        expect(forged(signed_out.get(service.url(path)), id), 401).await;
    }
    // Admission precedes JSON extraction, even for malformed writes.
    let settings = service.url("/api/settings/notifications");
    expect(forged(signed_out.put(settings).body("invalid"), id), 401).await;
    expect(signed_out.post(&addresses).json(&network), 401).await;
    expect(user.post(&addresses).json(&network), 403).await;
    assert_eq!(service.get(ADDRESSES).await["addresses"], json!([]));
    assert_eq!(service.post(ADDRESSES, network).await.0, 201);
    assert_eq!(service.get(ADDRESSES).await["addresses"][0]["name"], "Test");
    expect(signed_out.get(service.url("/api/filament/health")), 200).await;
    assert_eq!(service.fetch("/api/sign-in-policy").await.status(), 404);
    assert_eq!(
        service
            .post("/api/sign-in-policy", json!({"required":false}))
            .await
            .0,
        404
    );
}

#[tokio::test]
async fn malformed_and_ambiguous_sessions_never_authorize_a_write() {
    let (service, person) = local::with_user().await;
    let cookie = person.cookie(0).await;
    let client = Client::new();
    let url = service.url(PLACES);
    let shelf = json!({"name":"Store","kind":"shelf"});
    let write = || client.post(&url).json(&shelf);
    for request in [
        write().header("cookie", "prism3d_session=invalid"),
        write().header("cookie", format!("{cookie}; {cookie}")),
        write()
            .header("cookie", &cookie)
            .header("cookie", person.cookie(0).await),
        client
            .get(&url)
            .header("cookie", format!("{cookie}; {cookie}")),
    ] {
        expect(request, 401).await;
    }
    assert_eq!(service.get(PLACES).await["places"], json!([]));
    let valid = client
        .post(&url)
        .header("cookie", format!("other=1; {cookie}"));
    expect(valid.json(&shelf), 201).await;
}

async fn change(service: &Service, path: &str, grant: Value, status: u16) {
    let (actual, body) = service.send(Method::PUT, path, Some(grant)).await;
    assert_eq!(actual, status, "{body}");
}

#[tokio::test]
async fn role_changes_and_suspension_end_the_old_sessions_without_losing_the_last_admin() {
    let (service, person) = local::with_user().await;
    let admin = service.get(PERMISSIONS).await;
    let owner = format!("/api/people/{}", admin["profile"].as_str().unwrap());
    let access = format!("{owner}/access");
    let suspend = json!({"version":0,"role":"admin","suspended":true});
    let demote = json!({"version":0,"role":"user","printer_ids":null,"suspended":false});
    change(&service, &access, suspend.clone(), 409).await;
    change(&service, &access, demote, 409).await;
    let remove = format!("{owner}?version=0");
    assert_eq!(
        service.send(Method::DELETE, &remove, None).await,
        (409, json!({"code":"last_admin"}))
    );
    assert_eq!(service.get(PERMISSIONS).await, admin);

    let access = format!("/api/people/{}/access", person.id);
    let promote = json!({"version":0,"role":"admin","suspended":false});
    let user = person.client(0).await;
    let settings = service.url(ADDRESSES);
    expect(user.put(service.url(&access)).json(&promote), 403).await;
    change(&service, &access, promote, 204).await;
    change(&service, &access, suspend, 409).await;
    expect(user.get(&settings), 401).await;
    let promoted = person.client(1).await;
    expect(promoted.get(&settings), 200).await;
    let demote = json!({"version":1,"role":"user","printer_ids":null,"suspended":false});
    change(&service, &access, demote, 204).await;
    expect(promoted.get(&settings), 401).await;
    let current = person.client(2).await;
    expect(current.get(&settings), 403).await;
    let inventory = service.url(PLACES);
    expect(current.get(&inventory), 200).await;
    change(
        &service,
        &access,
        json!({"version":2,"role":"user","printer_ids":null,"suspended":true}),
        204,
    )
    .await;
    for client in [current, person.client(3).await] {
        expect(client.get(&inventory), 401).await;
        expect(client.get(service.url("/api/filament/events")), 401).await;
        expect(
            client
                .post(&inventory)
                .json(&json!({"kind":"shelf","name":"Store"})),
            401,
        )
        .await;
    }
    assert_eq!(service.get(PLACES).await["places"], json!([]));
}

#[tokio::test]
async fn removing_the_exact_passkey_revokes_the_session_even_with_another_device() {
    let (service, person) = local::with_user().await;
    let user = person.client(0).await;
    let permissions = service.url(PERMISSIONS);
    assert_eq!(private(user.get(&permissions)).await["role"], "user");
    let path = service.url(&format!("/api/people/passkeys/{}", person.passkey));
    expect(user.delete(&path), 409).await;
    let spare = person.another_device().await.client(0).await;
    expect(spare.delete(&path), 204).await;
    let shelf = json!({"name":"Store","kind":"shelf"});
    expect(user.post(service.url(PLACES)).json(&shelf), 401).await;
    expect(user.get(service.url(PLACES)), 401).await;
    expect(user.get(&permissions), 401).await;
    expect(spare.get(service.url(PLACES)), 200).await;
}

#[tokio::test]
async fn host_outage_denies_private_access_without_disabling_independent_clients() {
    let service = standalone().await;
    let shelf = json!({"name":"Store","kind":"shelf"});
    let reader = public::client(&service, &["places:read"]).await;
    assert_eq!(service.fetch(PLACES).await.status(), 200);
    sqlx::query("alter table profiles rename to unavailable")
        .execute(&service.host_pool)
        .await
        .unwrap();
    assert_eq!(service.fetch(PLACES).await.status(), 500);
    assert_eq!(service.fetch(ADDRESSES).await.status(), 500);
    assert_eq!(service.fetch("/api/filament/clients").await.status(), 500);
    assert_eq!(service.post(PLACES, shelf.clone()).await.0, 500);
    let endpoint = service.url("/api/filament/v1/places");
    expect(Client::new().get(&endpoint), 401).await;
    let authorized = Client::new().get(endpoint).bearer_auth(reader.token);
    expect(authorized, 200).await;
    sqlx::query("alter table unavailable rename to profiles")
        .execute(&service.host_pool)
        .await
        .unwrap();
    assert_eq!(service.get(PLACES).await["places"], json!([]));
    assert_eq!(service.post(PLACES, shelf).await.0, 201);
}
