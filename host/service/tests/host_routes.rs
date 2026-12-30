#[path = "host_routes/capture.rs"]
mod capture;
#[path = "host_routes/notifications.rs"]
mod notifications;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "host_routes/storage.rs"]
mod storage;
#[path = "host_routes/stores.rs"]
mod stores;
mod support;

use std::path::Path;
use std::time::Duration;

use axum::Router;
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::get;
use prism3d_contracts::host::configuration_v1::SourceId;
use prism3d_contracts::host::source_bindings_v1::{
    BindingPresence, BindingReadError, SourceBindings, SourceBindingsGrant, bind_source_bindings,
};
use prism3d_home_assistant::place_sensors::{PlaceBindings, PlaceReading, PlaceSensors};
use prism3d_host::{
    HomeAssistantMonitor, HostPool, LocalConfig, Reach, SettingsKey, StartupError, WorkshopProfile,
    admission, bundle_routes, help_documents, host_routes, read_settings_key, settings_routes,
    supervisor_settings_routes,
};
use prism3d_identity::Host;
use prism3d_identity::cookie::Way;
use prism3d_identity::ingress::Ingress;
use prism3d_identity::sign_in::Target;
use reqwest::{Client, Response, redirect};
use support::{PASSKEY, VERSION, database, host, session_headers, user};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use uuid::Uuid;

struct Server {
    client: Client,
    origin: String,
    task: JoinHandle<std::io::Result<()>>,
    session: Option<HeaderMap>,
}

impl Server {
    async fn start(router: Router) -> Self {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", socket.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(socket, router).await });
        let client = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        Self {
            client,
            origin,
            task,
            session: None,
        }
    }

    async fn with_session(mut self, pool: &HostPool) -> Self {
        self.session = Some(session_headers(pool, Way::Passkey(PASSKEY), VERSION).await);
        self
    }

    fn session(&self) -> HeaderMap {
        self.session.clone().expect("server has a browser fixture")
    }

    async fn get(&self, path: &str) -> Response {
        self.client
            .get(format!("{}{path}", self.origin))
            .send()
            .await
            .unwrap()
    }

    async fn get_as_user(&self, path: &str) -> Response {
        self.client
            .get(format!("{}{path}", self.origin))
            .headers(self.session())
            .send()
            .await
            .unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
async fn local_host_validation_requires_the_exact_sqlx_history() {
    let database = database().await;
    let pool = &database.pool;
    prism3d_host::migrate(pool).await.unwrap();
    assert!(prism3d_host::validate_local_database(pool).await.unwrap());
    let history: Vec<String> = support::fixture_query!(
        pool,
        query_scalar,
        fetch_all,
        "select description from _sqlx_migrations where success order by version",
    )
    .unwrap();
    assert_eq!(
        history,
        [
            "host",
            "release updates",
            "installation snapshots",
            "notifications",
            "browser sessions",
            "hosted sign in",
            "saved stores",
            "hosted link cutoffs",
            "hosted link provider",
            "workshop initialization",
            "browser pairing",
        ]
    );
    support::fixture_query!(
        execute,
        pool,
        "update _sqlx_migrations set checksum = $1",
        &[0_u8][..]
    )
    .unwrap();
    assert!(!prism3d_host::validate_local_database(pool).await.unwrap());
    assert!(prism3d_host::migrate(pool).await.is_err());
    support::fixture_query!(execute, pool, "drop table _sqlx_migrations").unwrap();
    assert!(!prism3d_host::validate_local_database(pool).await.unwrap());
}

#[tokio::test]
async fn host_starts_and_serves_sign_in_without_app_tables_or_routes() {
    let database = database().await;
    let mut config = support::config();
    config.settings_key = Some(SettingsKey::from_hex(&"ab".repeat(32)).unwrap());
    let prepared = prism3d_host::prepare_local(
        config,
        database.pool.clone(),
        prism3d_identity::Product::Prism3D,
        "http://localhost".into(),
        Some("<!DOCTYPE html><title>Host fixture</title>".into()),
    )
    .await
    .unwrap();
    let code = prepared
        .setup_code
        .expect("a new installation needs a setup code");
    let enrollment: Uuid = support::fixture_query!(
        &database.pool,
        query_scalar,
        fetch_one,
        "select id from join_codes where kind='setup'",
    )
    .unwrap();
    let setup = prism3d_identity::profiles::good_code(&database.pool, &code)
        .await
        .unwrap();
    assert_eq!(setup, Some(enrollment));
    let monitor = HomeAssistantMonitor::start_without_filament(&database.pool)
        .await
        .unwrap();
    let settings = settings_routes(
        &prepared.identity,
        prepared.settings_key,
        Reach::default(),
        monitor,
    );
    let router = host_routes(prepared.identity, Path::new("no-web-build")).merge(settings);
    let server = Server::start(router).await;

    assert_eq!(server.get("/health").await.status(), StatusCode::OK);
    let login = server.get("/login").await;
    assert_eq!(login.status(), StatusCode::OK);
    assert_ne!(
        login.text().await.unwrap(),
        "<!DOCTYPE html><title>Host fixture</title>"
    );
    let check = server.get("/api/session/profile").await;
    assert_eq!(check.status(), StatusCode::UNAUTHORIZED);
    assert!(!check.headers().contains_key("x-prism3d-role"));
    assert!(!check.headers().contains_key("x-prism3d-profile"));
    assert_eq!(
        server.get("/api/ai/providers").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        server.get("/api/settings/home-assistant").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        server.get("/api/settings/release-updates").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let root = server.get("/").await;
    assert_eq!(root.status(), StatusCode::SEE_OTHER);
    assert_eq!(root.headers()[header::LOCATION], "/login?next=%2F");
}

#[tokio::test]
async fn packaged_login_is_public_but_help_assets_require_a_current_session() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let root = tempfile::tempdir().unwrap();
    let login = "<!DOCTYPE html><title>Login fixture</title>";
    tokio::fs::write(root.path().join("login.html"), login)
        .await
        .unwrap();
    let assets = root.path().join("assets");
    tokio::fs::create_dir(&assets).await.unwrap();
    tokio::fs::write(assets.join("help.json"), b"[]")
        .await
        .unwrap();
    let server = Server::start(host_routes(host(&database.pool).await, root.path()))
        .await
        .with_session(&database.pool)
        .await;

    let response = server.get("/login").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.text().await.unwrap(), login);
    let asset = "/assets/help.json";
    assert_eq!(server.get(asset).await.status(), StatusCode::UNAUTHORIZED);
    let response = server.get_as_user(asset).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.text().await.unwrap(), "[]");
    assert_eq!(
        server.get_as_user("/assets/missing.js").await.status(),
        StatusCode::NOT_FOUND
    );

    support::fixture_query!(execute, &database.pool, "delete from passkeys").unwrap();
    let revoked = server.get_as_user(asset).await;
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
    assert!(!revoked.headers().contains_key(header::LOCATION));
}

#[tokio::test]
async fn profile_check_ignores_forged_browser_identity_and_rechecks_suspension() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let server = Server::start(host_routes(
        host(&database.pool).await,
        Path::new("no-web-build"),
    ))
    .await
    .with_session(&database.pool)
    .await;
    let request = || {
        server
            .client
            .get(format!("{}/api/session/profile", server.origin))
            .header("x-prism3d-profile", Uuid::from_u128(99).to_string())
            .header("x-prism3d-role", "admin")
    };
    let forged = request().send().await.unwrap();
    assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);
    assert!(!forged.headers().contains_key("x-prism3d-role"));
    assert!(!forged.headers().contains_key("x-prism3d-profile"));
    let session = || request().headers(server.session()).send();
    let verified = session().await.unwrap();
    assert_eq!(verified.status(), StatusCode::NO_CONTENT);
    assert_eq!(verified.headers()["x-prism3d-role"], "user");
    assert_eq!(
        verified.headers()["x-prism3d-profile"],
        support::PROFILE.to_string()
    );
    support::fixture_query!(
        execute,
        &database.pool,
        "update profiles set suspended=true"
    )
    .unwrap();
    let suspended = session().await.unwrap();
    assert_eq!(suspended.status(), StatusCode::UNAUTHORIZED);
    assert!(!suspended.headers().contains_key("x-prism3d-profile"));
}

#[test]
fn local_credentials_are_injected_without_reading_process_environment() {
    let session_key = "ERERERERERERERERERERERERERERERERERERERERERE=";
    let config =
        LocalConfig::read(|name| (name == "PRISM3D_SESSION_KEY").then(|| session_key.to_owned()))
            .expect("session key is the only required credential");
    assert_eq!(config.session_key, [17; 32]);
    assert!(config.providers.is_empty());
    assert!(config.settings_key.is_none());
    assert!(!config.replace_settings_key);
    assert!(matches!(
        LocalConfig::read(|_| None),
        Err(StartupError::SessionKey)
    ));
}

#[test]
fn key_replacement_requires_a_configured_file_even_without_local_sign_in() {
    assert!(matches!(
        read_settings_key(|name| {
            (name == "PRISM3D_SETTINGS_KEY_REPLACE").then(|| "true".to_owned())
        }),
        Err(StartupError::SettingsKeyFile(_))
    ));
}

#[tokio::test]
async fn absent_apps_do_not_serve_their_documents() {
    let database = database().await;
    let server = Server::start(host_routes(
        host(&database.pool).await,
        Path::new("no-web-build"),
    ))
    .await;
    for path in [
        "/filament",
        "/projects",
        "/printers/queue",
        "/printers/queue/uploads",
        "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        "/printers/maintenance",
        "/printers/parts",
        "/printers/timelapses",
        "/automations",
        "/plate-check/00000000-0000-0000-0000-000000000003",
        "/overlay",
        "/api/printers",
    ] {
        assert_eq!(
            server.get(path).await.status(),
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let settings = server.get("/settings?view=profile").await;
    assert_eq!(settings.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        settings.headers()[header::LOCATION],
        "/login?next=%2Fsettings%3Fview%3Dprofile"
    );
}

#[tokio::test]
async fn the_workshop_does_not_serve_retired_workspace_paths_or_uninstalled_editors() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let server = Server::start(bundle_routes(
        host,
        Path::new("no-web-build"),
        Some((
            WorkshopProfile::WithoutWorkflow,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await
    .with_session(&database.pool)
    .await;
    for path in [
        "/workspace/cad",
        "/workspace/slicer",
        "/workspace/uploads",
        "/workspace/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        "/library",
        "/library/import",
        "/projects",
        "/projects/workspace",
    ] {
        assert_eq!(
            server.get(path).await.status(),
            StatusCode::NOT_FOUND,
            "{path}"
        );
        let signed_in = server.get_as_user(path).await;
        assert_eq!(signed_in.status(), StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn signing_back_in_keeps_the_exact_project_bookmark() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let origin = host.public_url.clone();
    let server = Server::start(host_routes(host, Path::new("no-web-build"))).await;
    let session = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let signed_out = server
        .client
        .post(format!("{}/logout", server.origin))
        .header(header::ORIGIN, origin)
        .headers(session)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        signed_out.headers()[header::SET_COOKIE],
        "prism3d_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"
    );

    let bookmark = "/workspace/library/projects/d4464fe5-f670-41c5-a3a0-becd71e938f%66?from=saved+link&view=files%23notes";
    let response = server.get(&format!("/login/return{bookmark}")).await;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let login = response.headers()[header::LOCATION].to_str().unwrap();
    assert_eq!(
        login,
        "/login?next=%2Fworkspace%2Flibrary%2Fprojects%2Fd4464fe5-f670-41c5-a3a0-becd71e938f%2566%3Ffrom%3Dsaved%2Blink%26view%3Dfiles%2523notes"
    );

    let session = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let signed_in = server
        .client
        .get(format!("{}{login}", server.origin))
        .headers(session)
        .send()
        .await
        .unwrap();
    assert_eq!(signed_in.status(), StatusCode::SEE_OTHER);
    assert_eq!(signed_in.headers()[header::LOCATION], bookmark);
}

#[tokio::test]
async fn help_requires_a_session_and_returns_users_to_their_bookmark() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let index = host.web_index.clone().unwrap();
    let server = Server::start(bundle_routes(
        host,
        Path::new("no-web-build"),
        Some((
            WorkshopProfile::WithoutProjects,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await
    .with_session(&database.pool)
    .await;
    let bookmark = "/help/filament/places?from=labels&view=all";
    for path in ["/help", bookmark, "/help/other-app/first-3d-print"] {
        assert_eq!(
            server.get(path).await.status(),
            StatusCode::SEE_OTHER,
            "{path}"
        );
        let response = server.get_as_user(path).await;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(response.text().await.unwrap(), index.as_ref());
    }
    for path in [
        "/help/filament",
        "/help/filament/places/details",
        "/help/assets/missing.js",
        "/help/filament/places%2Ecss",
        "/help/not.an.app/places",
        "/help/filament/not--a-page",
    ] {
        assert_eq!(
            server.get(path).await.status(),
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let denied = server.get(bookmark).await;
    assert_eq!(denied.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        denied.headers()[header::LOCATION],
        "/login?next=%2Fhelp%2Ffilament%2Fplaces%3Ffrom%3Dlabels%26view%3Dall"
    );
    let login = server
        .get_as_user(denied.headers()[header::LOCATION].to_str().unwrap())
        .await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    assert_eq!(login.headers()[header::LOCATION], bookmark);
}

#[tokio::test]
async fn standalone_projects_keeps_help_private() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let index = host.web_index.clone().unwrap();
    let server = Server::start(help_documents(admission::admitted_document(
        host,
        Target::Profile,
    )))
    .await
    .with_session(&database.pool)
    .await;
    let path = "/help/projects/library";
    let signed_out = server.get(path).await;
    assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        signed_out.headers()[header::LOCATION],
        "/login?next=%2Fhelp%2Fprojects%2Flibrary"
    );
    assert_eq!(
        server.get("/help/assets/app.js").await.status(),
        StatusCode::NOT_FOUND
    );
    let response = server.get_as_user(path).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    assert_eq!(response.text().await.unwrap(), index.as_ref());
}

#[tokio::test]
async fn installed_printer_fallback_does_not_bypass_host_admission() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let mut host = host(&database.pool).await;
    host.web_index = None;
    let root = Path::new("no-web-build");
    let server = Server::start(bundle_routes(
        host,
        root,
        Some((
            WorkshopProfile::WithoutWorkflow,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await
    .with_session(&database.pool)
    .await;

    let signed_out = server.get("/").await;
    assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
    assert_eq!(signed_out.headers()[header::LOCATION], "/login?next=%2F");
    let signed_in = server.get_as_user("/").await;
    assert_eq!(signed_in.status(), StatusCode::OK);
    assert_eq!(
        signed_in.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        signed_in.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    assert_eq!(
        server.get_as_user("/help").await.status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn installed_printer_documents_keep_their_distinct_http_admission() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let root = tempfile::tempdir().unwrap();
    let renderer = "<!DOCTYPE html><title>Overlay fixture</title>";
    tokio::fs::write(root.path().join("overlay.html"), renderer)
        .await
        .unwrap();
    let server = Server::start(bundle_routes(
        host(&database.pool).await,
        root.path(),
        Some((
            WorkshopProfile::WithoutWorkflow,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await;
    let timelapses = server.get("/printers/timelapses?view=settings").await;
    assert_eq!(timelapses.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        timelapses.headers()[header::LOCATION],
        "/login?next=%2Fprinters%2Ftimelapses%3Fview%3Dsettings"
    );
    let plate_check = server
        .client
        .get(format!(
            "{}/plate-check/00000000-0000-0000-0000-000000000003",
            server.origin
        ))
        .headers(session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await)
        .send()
        .await
        .unwrap();
    assert_eq!(plate_check.status(), StatusCode::FORBIDDEN);
    let overlay = server.get("/overlay").await;
    assert_eq!(overlay.status(), StatusCode::OK);
    assert_eq!(overlay.headers()["referrer-policy"], "no-referrer");
    assert_eq!(overlay.headers()["x-robots-tag"], "noindex, nofollow");
    assert_eq!(overlay.text().await.unwrap(), renderer);
    for retired in ["/production", "/timelapses"] {
        assert_eq!(server.get(retired).await.status(), StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn fleet_and_printer_sections_require_a_current_profile() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let index = host.web_index.as_deref().unwrap().to_owned();
    let server = Server::start(bundle_routes(
        host,
        Path::new("no-web-build"),
        Some((
            WorkshopProfile::WithoutWorkflow,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await
    .with_session(&database.pool)
    .await;
    for (address, target) in [
        ("/", "/login?next=%2F"),
        ("/?view=fleet", "/login?next=%2F%3Fview%3Dfleet"),
        ("/settings?token=do-not-forward", "/login?next=%2F"),
        ("/printers/parts?%63ode=one-time", "/login?next=%2F"),
        (
            "/printers/maintenance?from=bookmark",
            "/login?next=%2Fprinters%2Fmaintenance%3Ffrom%3Dbookmark",
        ),
        ("/printers/parts", "/login?next=%2Fprinters%2Fparts"),
    ] {
        let signed_out = server.get(address).await;
        assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
        assert_eq!(signed_out.headers()[header::LOCATION], target);
        let signed_in = server.get_as_user(address).await;
        assert_eq!(signed_in.status(), StatusCode::OK);
        assert_eq!(signed_in.text().await.unwrap(), index);
    }
    let write = server
        .client
        .post(format!("{}/printers/parts", server.origin))
        .body("must not be replayed")
        .send()
        .await
        .unwrap();
    assert_eq!(write.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert!(!write.headers().contains_key(header::LOCATION));
}

#[tokio::test]
async fn only_workshops_with_cad_admit_turn_requests() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let monitor = HomeAssistantMonitor::start_without_filament(&database.pool)
        .await
        .unwrap();
    for (profile, expected) in [
        (
            WorkshopProfile::WithoutWorkflow,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
        (
            WorkshopProfile::WithWorkflow,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
        (WorkshopProfile::WithoutProjects, StatusCode::NOT_FOUND),
    ] {
        let router = profile.settings_routes(&host, None, Reach::default(), monitor.clone());
        let server = Server::start(router)
            .await
            .with_session(&database.pool)
            .await;
        let url = format!("{}/api/ai/cad/turn", server.origin);
        let answer = server
            .client
            .post(url)
            .headers(server.session())
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), expected);
    }
}

#[tokio::test]
async fn workspace_registers_provider_and_cad_routes_but_not_invoice_routes() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let mut host = host(&database.pool).await.unwrap();
    host.product = prism3d_identity::Product::Workspace;
    let server = Server::start(prism3d_ai::workspace_routes(host, None, Reach::default()))
        .await
        .with_session(&database.pool)
        .await;

    assert_eq!(
        server.get("/api/ai/providers").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        server.get_as_user("/api/ai/providers").await.status(),
        StatusCode::OK
    );
    assert_eq!(
        server.get_as_user("/api/ai/models/invoice").await.status(),
        StatusCode::NOT_FOUND
    );
    for (path, status) in [
        ("/api/ai/invoices/read", StatusCode::NOT_FOUND),
        ("/api/ai/cad/turn", StatusCode::UNSUPPORTED_MEDIA_TYPE),
    ] {
        let answer = server
            .client
            .post(format!("{}{path}", server.origin))
            .headers(server.session())
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), status, "{path}");
    }
}

#[tokio::test]
async fn the_workshop_document_routes_follow_the_selected_profile() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let root = tempfile::tempdir().unwrap();
    let projects = root.path().join("projects");
    tokio::fs::create_dir(&projects).await.unwrap();
    for name in ["index.html", "with-workflow.html", "without-projects.html"] {
        tokio::fs::write(projects.join(name), name).await.unwrap();
    }
    for (profile, projects_entry) in [
        (WorkshopProfile::WithoutWorkflow, Some("index.html")),
        (WorkshopProfile::WithWorkflow, Some("with-workflow.html")),
        (WorkshopProfile::WithoutProjects, None),
    ] {
        let mut host = host(&database.pool).await;
        if matches!(profile, WorkshopProfile::WithWorkflow) {
            // With no packaged Host entry, even an installed route has no shell to serve.
            host.web_index = None;
        }
        let server = Server::start(bundle_routes(
            host,
            root.path(),
            Some((profile, get(|| async { "Printer fixture" }))),
            Router::new(),
        ))
        .await
        .with_session(&database.pool)
        .await;
        let path = "/_prism3d/release/projects";
        let response = server.get_as_user(path).await;
        if let Some(entry) = projects_entry {
            assert_eq!(server.get(path).await.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["x-prism3d-document"], "host");
            assert_eq!(response.headers()[header::CONTENT_TYPE], "text/html");
            assert_eq!(response.text().await.unwrap(), entry);
        } else {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
        for path in [
            "/printers/queue",
            "/printers/queue/uploads",
            "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        ] {
            assert_eq!(
                server.get(path).await.status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
            assert_eq!(
                server.get_as_user(path).await.status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
    }
}

#[tokio::test]
async fn queue_and_upload_documents_require_the_same_current_signed_in_profile() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let index = host.web_index.as_deref().unwrap().to_owned();
    let server = workflow_server(host).await;
    let bookmarks = [
        (
            "/printers/queue?from=bookmark",
            "/login?next=%2Fprinters%2Fqueue%3Ffrom%3Dbookmark",
        ),
        (
            "/printers/queue/uploads",
            "/login?next=%2Fprinters%2Fqueue%2Fuploads",
        ),
        (
            "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938f%66?from=saved+link&view=files%23notes",
            "/login?next=%2Fprinters%2Fqueue%2Fuploads%2Fd4464fe5-f670-41c5-a3a0-becd71e938f%2566%3Ffrom%3Dsaved%2Blink%26view%3Dfiles%2523notes",
        ),
    ];
    let current = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let stale = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION + 1).await;
    let request = |path, headers: &HeaderMap| {
        server
            .client
            .get(format!("{}{path}", server.origin))
            .headers(headers.clone())
            .send()
    };
    for (path, login) in bookmarks {
        let signed_out = server.get(path).await;
        assert_eq!(signed_out.status(), StatusCode::SEE_OTHER, "{path}");
        assert_eq!(signed_out.headers()[header::LOCATION], login, "{path}");

        let signed_in = request(path, &current).await.unwrap();
        assert_eq!(signed_in.status(), StatusCode::OK, "{path}");
        assert_eq!(signed_in.headers()["x-prism3d-document"], "host", "{path}");
        assert_eq!(
            signed_in.headers()[header::CACHE_CONTROL],
            "private, no-store",
            "{path}"
        );
        assert_eq!(signed_in.text().await.unwrap(), index, "{path}");

        let revoked = request(path, &stale).await.unwrap();
        assert_eq!(revoked.status(), StatusCode::SEE_OTHER, "{path}");
        assert_eq!(revoked.headers()[header::LOCATION], login, "{path}");
    }

    support::close(&database.pool).await;
    for (path, _) in bookmarks {
        assert_eq!(
            request(path, &current).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "{path}"
        );
    }
}

#[tokio::test]
async fn the_workflow_does_not_redirect_unknown_upload_paths_to_sign_in() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let server = workflow_server(host(&database.pool).await)
        .await
        .with_session(&database.pool)
        .await;
    for path in [
        "/workspace/uploads",
        "/workspace/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        "/printers/queue/uploads/",
        "/printers/queue/uploads/not-a-uuid",
        "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff%2Fextra",
        "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff/extra",
        "/printers/queue/uploads-more",
    ] {
        for response in [server.get(path).await, server.get_as_user(path).await] {
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(!response.headers().contains_key(header::LOCATION), "{path}");
        }
    }
}

#[tokio::test]
async fn upload_documents_admit_head_but_not_writes() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let server = workflow_server(host(&database.pool).await).await;
    let url = format!(
        "{}/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        server.origin
    );
    let head = server
        .client
        .head(&url)
        .headers(session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await)
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.bytes().await.unwrap().is_empty());
    let write = server.client.post(url).send().await.unwrap();
    assert_eq!(write.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert!(!write.headers().contains_key(header::LOCATION));
}

async fn workflow_server(host: Host) -> Server {
    Server::start(bundle_routes(
        host,
        Path::new("no-web-build"),
        Some((
            WorkshopProfile::WithWorkflow,
            get(|| async { "Printer fixture" }),
        )),
        Router::new(),
    ))
    .await
}

#[tokio::test]
async fn supervisor_settings_start_with_the_host_baseline_but_do_not_mount_manual_configuration() {
    let database = database().await;
    // The managed monitor can only open sockets to this disposable loopback peer.
    let endpoint = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ingress = Ingress::fixture(endpoint.local_addr().unwrap().port());
    let (grant, _) = bind_source_bindings();
    let routes = supervisor_settings_routes(
        database.pool.clone(),
        ingress,
        None,
        Reach::default(),
        std::sync::Arc::new(NoPlaceBindings),
        grant,
    )
    .await
    .unwrap();
    let server = Server::start(routes).await;
    for path in ["/api/settings/home-assistant/status", "/api/ai/providers"] {
        assert_eq!(server.get(path).await.status(), StatusCode::UNAUTHORIZED);
    }
    assert_eq!(
        server.get("/api/settings/home-assistant").await.status(),
        StatusCode::NOT_FOUND
    );
}

type Answer<'a, T> = std::pin::Pin<Box<dyn Future<Output = T> + Send + 'a>>;

struct NoPlaceBindings;

impl SourceBindings for NoPlaceBindings {
    fn binding_presence<'a>(
        &'a self,
        _: &'a SourceBindingsGrant,
        _: SourceId,
    ) -> Answer<'a, Result<BindingPresence, BindingReadError>> {
        Box::pin(async { Ok(BindingPresence::Clear) })
    }
}

impl PlaceSensors for NoPlaceBindings {
    fn bindings<'a>(&'a self, _: SourceId, _: &'a str) -> Answer<'a, sqlx::Result<PlaceBindings>> {
        Box::pin(async { Ok(PlaceBindings::new()) })
    }

    fn publish<'a>(
        &'a self,
        _: SourceId,
        _: &'a str,
        _: Vec<PlaceReading>,
    ) -> Answer<'a, sqlx::Result<PlaceBindings>> {
        Box::pin(async { Ok(PlaceBindings::new()) })
    }

    fn reset<'a>(&'a self, _: SourceId, _: &'a str) -> Answer<'a, sqlx::Result<PlaceBindings>> {
        Box::pin(async { Ok(PlaceBindings::new()) })
    }

    fn forget(&self, _: SourceId) -> Answer<'_, sqlx::Result<()>> {
        Box::pin(async { Ok(()) })
    }
}
