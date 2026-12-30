//! Exercise mounted routes with the real Host and two disposable stores.

use std::sync::Arc;

use axum::{Extension, Router};
use filament_service::{BundlePorts, ProxyIngress, Sources};
use prism3d_contracts::host::configuration_v1::bind_source_configuration;
use prism3d_host::{Host, HostSourceConfiguration, LocalIdentity, Product};
use prism3d_identity::{cookie::Way, cookie_headers::SESSION_COOKIE};
use reqwest::{Client, StatusCode};
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::support::{OwnerDatabase, settings};

const DOCUMENT: &str = "without-projects.html";
const API: &str = "/api/filament";
const SPOOLS: &str = "/spoolman/api/v1/spool";

async fn listen(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

struct Bundle {
    workshop: test_support::Postgres,
    inventory: OwnerDatabase,
    _web: tempfile::TempDir,
    host: Host,
    direct: String,
    proxy: String,
}

impl Bundle {
    async fn start() -> Self {
        let (workshop, inventory) =
            tokio::join!(test_support::host_database(), OwnerDatabase::fresh());
        inventory.pool.migrate().await.unwrap();
        let web = tempfile::tempdir().unwrap();
        tokio::fs::write(web.path().join(DOCUMENT), "<title>Reduced Filament</title>")
            .await
            .unwrap();
        let host = Host {
            product: Product::Prism3D,
            pool: workshop.pool.clone().into(),
            grant_fences: Default::default(),
            session_key: Arc::new([11; 32]),
            public_url: "https://workshop.example".into(),
            providers: Arc::default(),
            hosted_approvals: None,
            http: Client::new(),
            web_index: None,
            login_index: None,
        };
        let (grant, access) = bind_source_configuration();
        let mut settings = settings(&inventory, "/nonexistent/catalog".into());
        settings.public_url.clone_from(&host.public_url);
        settings.web_root = web.path().into();
        let (router, _changes) = filament_service::mount(
            &settings,
            inventory.pool.clone(),
            BundlePorts {
                host: host.clone(),
                identity: Arc::new(LocalIdentity::new(host.clone())),
                sources: Sources::from_release(
                    Arc::new(HostSourceConfiguration::new(host.pool.clone(), access)),
                    grant,
                ),
                machines: None,
                material_wakes: tokio::sync::watch::channel(()).1,
                document: DOCUMENT,
            },
        )
        .await
        .unwrap();
        let direct = listen(router.clone()).await;
        let proxy = listen(router.layer(Extension(ProxyIngress))).await;
        Self {
            workshop,
            inventory,
            _web: web,
            host,
            direct,
            proxy,
        }
    }
}

async fn profile_cookie(host: &Host, role: &str) -> (Uuid, String) {
    let pool = host
        .pool
        .postgres()
        .expect("bundled fixture uses PostgreSQL Host");
    let (profile, passkey): (Uuid, Uuid) = sqlx::query_as(
        "with profile as (
            insert into profiles (id, name, workshop_role)
            values (gen_random_uuid(), 'Fixture', $1) returning id
         )
         insert into passkeys(id, profile_id, credential_id, credential, label)
         select gen_random_uuid(), id, uuid_send(gen_random_uuid()), '{}', 'Fixture key' from profile
         returning profile_id, id",
    ).bind(role).fetch_one(pool).await.unwrap();
    let proof = test_support::browser_cookie(
        &host.pool,
        &host.session_key,
        Way::Passkey(passkey),
        profile,
        0,
    )
    .await;
    (profile, format!("{SESSION_COOKIE}={proof}"))
}

#[tokio::test]
async fn mounted_events_stop_on_a_grant_change_even_when_the_profile_can_still_read() {
    use super::events;
    let bundle = Bundle::start().await;
    let (profile, cookie) = profile_cookie(&bundle.host, "user").await;
    let client = Client::new();
    let url = format!("{}{API}/events", bundle.proxy);
    let subscribe = || client.get(&url).header("cookie", &cookie);
    let mut stream = events::open(subscribe()).await;
    events::notify(&bundle.inventory.pool).await;
    events::delivered(&mut stream).await;
    sqlx::query("update profiles set workshop_role = 'admin', access_version = 1 where id = $1")
        .bind(profile)
        .execute(&bundle.workshop.pool)
        .await
        .unwrap();
    events::notify(&bundle.inventory.pool).await;
    events::closed(stream).await;
    assert_eq!(
        subscribe().send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn removing_the_mounted_browsers_passkey_stops_its_stream() {
    use super::events;
    let bundle = Bundle::start().await;
    let (profile, cookie) = profile_cookie(&bundle.host, "user").await;
    let url = format!("{}{API}/events", bundle.proxy);
    let stream = events::open(Client::new().get(url).header("cookie", cookie)).await;
    sqlx::query("delete from passkeys where profile_id = $1")
        .bind(profile)
        .execute(&bundle.workshop.pool)
        .await
        .unwrap();
    events::notify(&bundle.inventory.pool).await;
    events::closed(stream).await;
}

#[tokio::test]
async fn mounted_inventory_uses_the_exact_host_session_and_release_document() {
    let bundle = Bundle::start().await;
    let (profile, cookie) = profile_cookie(&bundle.host, "admin").await;
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let catalog = format!("{}/filament/catalog?from=saved", bundle.proxy);
    let clients = format!("{}{API}/clients", bundle.proxy);
    let register = || {
        client
            .post(&clients)
            .header("cookie", &cookie)
            .json(&serde_json::json!({"name": "fixture", "scopes": ["spools:read"]}))
    };
    for (origin, status) in [
        (&bundle.direct, StatusCode::OK),
        (&bundle.proxy, StatusCode::UNAUTHORIZED),
    ] {
        let probe = client
            .get(format!("{origin}{API}/health"))
            .send()
            .await
            .unwrap();
        assert_eq!(probe.status(), status);
    }
    let unauthenticated = client.get(&catalog).send().await.unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        unauthenticated.headers()["location"],
        "/login?next=%2Ffilament%2Fcatalog%3Ffrom%3Dsaved"
    );
    let admitted = client
        .get(&catalog)
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(admitted.status(), StatusCode::OK);
    assert_eq!(admitted.headers()["cache-control"], "private, no-store");
    assert_eq!(admitted.headers()["x-prism3d-document"], "host");
    assert_eq!(
        admitted.text().await.unwrap(),
        "<title>Reduced Filament</title>"
    );
    let created = register().send().await.unwrap();
    assert_eq!(
        created.status(),
        StatusCode::CREATED,
        "{}",
        created.text().await.unwrap()
    );
    assert_eq!(
        client
            .get(&clients)
            .header("cookie", &cookie)
            .header("x-filament-if-profile", Uuid::new_v4().to_string())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN,
    );
    sqlx::query("delete from passkeys where profile_id = $1")
        .bind(profile)
        .execute(&bundle.workshop.pool)
        .await
        .unwrap();
    assert_eq!(
        register().send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn neither_listener_accepts_forged_profiles_or_allows_user_administration() {
    let bundle = Bundle::start().await;
    let client = Client::new();
    for origin in [&bundle.direct, &bundle.proxy] {
        for path in [
            "catalog",
            "spools",
            "events",
            "clients",
            "labels/spools/K7Q2M.png",
        ] {
            let response = client
                .get(format!("{origin}{API}/{path}"))
                .header("x-prism3d-role", "admin")
                .header("x-prism3d-profile", Uuid::new_v4().to_string())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
            assert!(!response.headers().contains_key("location"));
        }
    }
    let (_, cookie) = profile_cookie(&bundle.host, "user").await;
    for origin in [&bundle.direct, &bundle.proxy] {
        for (path, status) in [
            ("spools", 200),
            ("events", 200),
            ("clients", 403),
            ("trusted-proxies", 403),
            ("v1/spools", 401),
        ] {
            let response = client
                .get(format!("{origin}{API}/{path}"))
                .header("cookie", &cookie)
                .header("x-prism3d-role", "admin")
                .header("x-prism3d-profile", Uuid::new_v4().to_string())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{path}");
        }
    }
}

#[tokio::test]
async fn bundled_documents_and_private_apis_fail_closed_on_host_admission_outage() {
    let bundle = Bundle::start().await;
    let (_, cookie) = profile_cookie(&bundle.host, "user").await;
    sqlx::query("alter table profiles rename to unavailable_profiles")
        .execute(&bundle.workshop.pool)
        .await
        .unwrap();
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    for path in ["/filament/catalog", "/api/filament/spools"] {
        let response = client
            .get(format!("{}{path}", bundle.proxy))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "{path}"
        );
        assert!(!response.headers().contains_key("location"));
        assert!(!response.headers().contains_key("x-prism3d-document"));
    }
}

#[tokio::test]
async fn the_direct_listener_cannot_assert_the_trusted_proxy_address() {
    let bundle = Bundle::start().await;
    let seed = match bundle.inventory.pool.engine() {
        filament_service::Engine::Postgres =>
            "insert into spoolman_addresses (id, network, name) values ($1, '192.0.2.4/32', 'fixture')",
        filament_service::Engine::Sqlite =>
            "insert into spoolman_addresses (id, network, name, network_family, network_first, network_last)
             values ($1, '192.0.2.4/32', 'fixture', 4, x'C0000204', x'C0000204')",
    };
    crate::owner_sql!(
        &bundle.inventory.pool,
        sqlx::query(seed).bind(Uuid::new_v4()),
        execute
    )
    .unwrap();
    let caller = Client::new();
    let request = |origin: &str| {
        caller
            .get(format!("{origin}{SPOOLS}"))
            .header("x-prism3d-client-address", "192.0.2.4")
            .header("x-prism3d-role", "admin")
    };
    assert_eq!(
        request(&bundle.direct).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&bundle.proxy).send().await.unwrap().status(),
        StatusCode::OK
    );
}
