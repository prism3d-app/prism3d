//! Gate and wire refusals. The composed capture_settings suite supplies the
//! actual Observations owner and exercises durable edits and live producers.

use std::sync::Arc;

use axum::{Extension, body::Body, http::Request};
use prism3d_contracts::{
    host::identity_v1::{
        Action, AdmissionTarget, Caller, Identity, IdentityError, bind_caller_audience,
    },
    observations::capture_v1::{
        Administration, Configuration, Decision, Overview, Revision, Settings,
    },
};
use prism3d_host::{
    HostPool, LocalIdentity,
    capture::{Supervisor, ingress_routes, local_routes},
};
use prism3d_identity::cookie::Way;
use reqwest::{Method, RequestBuilder, StatusCode, header};
use serde_json::{Value, json};
use sqlx::{
    postgres::PgPoolOptions,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
};
use tokio::sync::Notify;
use tower::ServiceExt;
use uuid::Uuid;

use super::{Server, notifications::home_assistant::admin_fixture};
use crate::support::{
    PASSKEY, VERSION, close, database, fixture_query, host, member, session_headers,
};

const PATH: &str = "/api/settings/capture";

struct Empty(Arc<dyn Identity>);

impl Administration for Empty {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        _: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            self.0.authorize(caller, Action::Administer).await?;
            Ok(Overview {
                settings: Settings {
                    revision: Uuid::from_u128(42).into(),
                    configuration: Configuration::default(),
                },
                channels: Vec::new(),
                impacts: Vec::new(),
            })
        })
    }

    fn save<'a>(&'a self, caller: &'a Caller, _: Settings) -> Decision<'a, Revision> {
        Box::pin(async move {
            self.0.authorize(caller, Action::Administer).await?;
            // A scoped write hold is not the Admin's ordinary session.
            assert_eq!(
                self.0.authorize(caller, Action::Submit).await,
                Err(IdentityError::Forbidden)
            );
            Ok(Uuid::from_u128(43).into())
        })
    }
}

fn request(server: &Server, method: Method) -> RequestBuilder {
    let path = if method == Method::POST {
        "/preview"
    } else {
        ""
    };
    server
        .client
        .request(method, format!("{}{PATH}{path}", server.origin))
        .headers(session_headers(Way::Passkey(PASSKEY), VERSION))
}

struct Paused {
    owner: Empty,
    inspected: Notify,
    release: Notify,
}

impl Administration for Paused {
    fn inspect<'a>(
        &'a self,
        caller: &'a Caller,
        edit: Option<&'a Settings>,
    ) -> Decision<'a, Overview> {
        Box::pin(async move {
            let view = self.owner.inspect(caller, edit).await?;
            self.inspected.notify_one();
            self.release.notified().await;
            Ok(view)
        })
    }

    fn save<'a>(&'a self, _: &'a Caller, _: Settings) -> Decision<'a, Revision> {
        panic!("read and preview must never write")
    }
}

#[tokio::test]
async fn demotion_while_inspecting_withholds_settings() {
    withhold_after_demotion(Method::GET, "edit").await;
}

#[tokio::test]
async fn demotion_while_inspecting_withholds_preview() {
    withhold_after_demotion(Method::POST, "impacts").await;
}

async fn withhold_after_demotion(method: Method, key: &str) {
    let db = database().await;
    let identity = Arc::new(LocalIdentity::new(host(&db.pool).await));
    member(&db.pool, &[]).await;
    let restore = || async {
        fixture_query!(
            execute,
            &db.pool,
            "update profiles set workshop_role='admin',printer_ids=null"
        )
        .unwrap();
    };
    restore().await;
    let paused = Arc::new(Paused {
        owner: Empty(identity.clone()),
        inspected: Notify::new(),
        release: Notify::new(),
    });
    let server = Server::start(local_routes(identity, Some(paused.clone()))).await;
    let edit = json!({"revision":Uuid::from_u128(42), "workshop": [], "profiles": [],
        "assignments": [], "devices": [], "series": []});
    let send = || {
        let request = request(&server, method.clone());
        if method == Method::POST {
            request.json(&edit)
        } else {
            request
        }
        .send()
    };
    let demote = async {
        paused.inspected.notified().await;
        fixture_query!(
            execute,
            &db.pool,
            "update profiles set workshop_role='member'"
        )
        .unwrap();
        paused.release.notify_one();
    };
    let (response, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(send(), demote)
    })
    .await
    .unwrap();
    let denied = response.unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(denied.bytes().await.unwrap().is_empty());
    restore().await;
    paused.release.notify_one();
    let recovered = send().await.unwrap();
    assert_eq!(recovered.status(), StatusCode::OK);
    assert!(recovered.json::<Value>().await.unwrap().get(key).is_some());
}

#[tokio::test]
async fn unavailable_is_not_an_empty_policy_and_is_private_to_admins() {
    let db = database().await;
    let identity = Arc::new(LocalIdentity::new(host(&db.pool).await));
    member(&db.pool, &[]).await;
    let server = Server::start(local_routes(identity, None)).await;
    assert_eq!(server.get(PATH).await.status(), StatusCode::UNAUTHORIZED);
    for method in [Method::GET, Method::POST, Method::PUT] {
        let response = request(&server, method)
            .header("x-prism3d-role", "admin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
    }
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set workshop_role='admin',printer_ids=null"
    )
    .unwrap();
    let read = || request(&server, Method::GET);
    let stale = read().header("x-filament-if-profile", Uuid::nil().to_string());
    assert_eq!(
        stale.send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let unavailable = read().send().await.unwrap();
    assert_eq!(unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        unavailable.json::<Value>().await.unwrap(),
        json!({"code":"capture_unavailable"})
    );
    close(&db.pool).await;
    assert_eq!(
        read().send().await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
async fn read_and_save_share_a_single_host_connection_without_losing_the_admin_hold() {
    let db = database().await;
    let pool = if let Some(url) = db.postgres_url() {
        HostPool::Postgres(
            PgPoolOptions::new()
                .max_connections(1)
                .connect(url)
                .await
                .unwrap(),
        )
    } else {
        let options = SqliteConnectOptions::new().filename(db.sqlite_path().unwrap());
        HostPool::Sqlite(
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap(),
        )
    };
    let local = host(&pool).await;
    member(&pool, &[]).await;
    fixture_query!(
        execute,
        &pool,
        "update profiles set workshop_role='admin',printer_ids=null"
    )
    .unwrap();
    let identity = Arc::new(LocalIdentity::new(local.clone()));
    let owner = Arc::new(Empty(identity.clone()));
    let foreign = Server::start(local_routes(
        Arc::new(LocalIdentity::new(local)),
        Some(owner.clone()),
    ))
    .await;
    let rejected = request(&foreign, Method::GET).send().await.unwrap();
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);

    let server = Server::start(local_routes(identity, Some(owner))).await;
    let edit = json!({"revision":Uuid::from_u128(42), "workshop": [], "profiles": [],
        "assignments": [], "devices": [], "series": []});
    let (read, save) = tokio::join!(
        request(&server, Method::GET).send(),
        request(&server, Method::PUT).json(&edit).send()
    );
    assert_eq!(read.unwrap().status(), StatusCode::OK);
    assert_eq!(save.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn a_grant_revoked_during_upload_cannot_reach_the_save() {
    let db = database().await;
    let identity = Arc::new(LocalIdentity::new(host(&db.pool).await));
    member(&db.pool, &[]).await;
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set workshop_role='admin',printer_ids=null"
    )
    .unwrap();
    let routes = local_routes(identity.clone(), Some(Arc::new(Empty(identity))));
    let upload = futures_util::stream::once(async move {
        // Body extraction follows the initial admission, with no Host
        // transaction held while a client is still sending the request.
        fixture_query!(execute, &db.pool, "delete from passkeys").unwrap();
        let edit = json!({"revision": Uuid::from_u128(42), "workshop": [], "profiles": [],
            "assignments": [], "devices": [], "series": []});
        Ok::<_, std::io::Error>(edit.to_string())
    });
    let mut request = Request::put(PATH)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from_stream(upload))
        .unwrap();
    request
        .headers_mut()
        .extend(session_headers(Way::Passkey(PASSKEY), VERSION));
    let response = routes.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn only_complete_unambiguous_documents_can_reach_the_owner() {
    let db = database().await;
    let identity = Arc::new(LocalIdentity::new(host(&db.pool).await));
    member(&db.pool, &[]).await;
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set workshop_role='admin',printer_ids=null"
    )
    .unwrap();
    let server = Server::start(local_routes(
        identity.clone(),
        Some(Arc::new(Empty(identity))),
    ))
    .await;
    let view = request(&server, Method::GET)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let edit = &view["edit"];
    let write = || request(&server, Method::PUT);
    let cell = json!({"phase":"print","purpose":"history","sampling":"full"});
    let profile = json!({"id":Uuid::from_u128(9),"name":"Prints","schedule":[]});
    let mut repeated = edit.clone();
    repeated["workshop"] = json!([cell, cell]);
    let mut duplicate = edit.clone();
    duplicate["profiles"] = json!([profile, profile]);
    let mut interval = edit.clone();
    interval["workshop"] =
        json!([{"phase":"idle","purpose":"history","sampling":{"interval_seconds":0}}]);
    let mut time = edit.clone();
    time["at"] = json!("caller-controlled");
    for (request, status) in [
        (write().body("not json"), 415),
        (
            write()
                .header(header::CONTENT_TYPE, "application/json")
                .body("{"),
            400,
        ),
        (write().json(&"x".repeat(1_048_577)), 413),
        (write().json(&json!({"revision":edit["revision"]})), 422),
        (write().json(&time), 422),
        (write().json(&duplicate), 422),
        (write().json(&interval), 422),
        (request(&server, Method::POST).json(&repeated), 422),
    ] {
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"code":"invalid_capture_settings"})
        );
    }
    assert_eq!(
        write().json(edit).send().await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn ingress_is_bound_to_the_verified_user_not_cookies_or_role_headers() {
    let identity = Supervisor::bind();
    let user = bind_caller_audience().0.issue(());
    assert_eq!(
        identity.admit(&user, AdmissionTarget::Profile).await,
        Err(IdentityError::Forbidden)
    );
    assert_eq!(
        identity.authorize(&user, Action::Submit).await,
        Err(IdentityError::Forbidden)
    );
    assert_eq!(
        identity.authorize(&user, Action::Administer).await,
        Err(IdentityError::NotAdmitted)
    );
    let routes = ingress_routes(identity.clone(), Some(Arc::new(Empty(identity))));
    let unsigned = Server::start(routes.clone()).await;
    let response = request(&unsigned, Method::GET)
        .header("x-prism3d-role", "admin")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(response.headers()["x-filament-access"], "denied");

    let (core, verified) = admin_fixture().await;
    let server = Server::start(routes.layer(Extension(verified))).await;
    let read = server.get(PATH).await;
    assert_eq!(read.status(), StatusCode::OK);
    let edit = &read.json::<Value>().await.unwrap()["edit"];
    let save = || request(&server, Method::PUT).json(edit);
    assert_eq!(save().send().await.unwrap().status(), StatusCode::OK);
    drop(core);
    let lost = save().send().await.unwrap();
    assert_eq!(lost.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(lost.headers()["x-filament-access"], "denied");
}
