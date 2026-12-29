use axum::extract::{
    State, WebSocketUpgrade,
    ws::{Message, WebSocket},
};
use axum::{Extension, Json, Router, routing::get};
use prism3d_contracts::host::{
    notification_attachments_v1::{Attachments, Photo},
    notifications_v1::Receipt,
    source_bindings_v1::bind_source_bindings,
};
use prism3d_host::supervisor_settings_routes;
use prism3d_identity::ingress::{Ingress, SUPERVISOR};
use tokio::sync::{Notify, mpsc};

use super::*;

const ADMIN: &str = "33333333333343338333333333333333";

#[derive(Clone)]
struct Core {
    calls: mpsc::Sender<Value>,
    pause: Option<Arc<Notify>>,
}

async fn say(socket: &mut WebSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

// Core 2026.12.3: tests/components/websocket_api/test_commands.py,
// test_call_service_not_found and test_call_service_child_not_found.
fn missing_service(id: u32, name: &str) -> Value {
    json!({"type":"result","id":id,"success":false,"error":{
        "code":"not_found","message":format!("Service notify.{name} not found."),
        "translation_domain":"homeassistant","translation_key":"service_not_found",
        "translation_placeholders":{"domain":"notify","service":name}
    }})
}

async fn socket(mut ws: WebSocket, core: Core) {
    say(&mut ws, json!({"type":"auth_required"})).await;
    let auth = ws.recv().await.unwrap().unwrap();
    let auth: Value = serde_json::from_slice(&auth.into_data()).unwrap();
    if !matches!(
        auth["access_token"].as_str(),
        Some("fixture" | "manual-fixture")
    ) {
        say(&mut ws, json!({"type":"auth_invalid"})).await;
        return;
    }
    if let Some(pause) = core.pause {
        core.calls.send(auth).await.unwrap();
        pause.notified().await;
    }
    say(&mut ws, json!({"type":"auth_ok"})).await;
    let Some(Ok(Message::Text(command))) = ws.recv().await else {
        return;
    };
    let command: Value = serde_json::from_str(&command).unwrap();
    let reply = match command["type"].as_str() {
        Some("config/auth/list") => json!({"type":"result","id":1,"success":true,"result":[{
            "id":ADMIN,"is_active":true,"system_generated":false,"is_owner":false,"group_ids":["system-admin"]
        }]}),
        Some("ping") => json!({"type":"pong","id":1}),
        Some("call_service") => {
            let service = command["service"].as_str().unwrap().to_owned();
            core.calls.send(command).await.unwrap();
            let Some(reply) = service_reply(&service) else {
                return;
            };
            reply
        }
        _ => return,
    };
    say(&mut ws, reply).await;
}

fn service_reply(service: &str) -> Option<Value> {
    Some(match service {
        "lost" => return None,
        "missing" => missing_service(1, "missing"),
        "mismatched" => missing_service(2, "mismatched"),
        "wrong_service" => missing_service(1, "another"),
        "wrong_domain" => {
            let mut reply = missing_service(1, "wrong_domain");
            reply["error"]["translation_placeholders"]["domain"] = json!("other");
            reply
        }
        "other_key" => {
            let mut reply = missing_service(1, "other_key");
            reply["error"]["translation_key"] = json!("entity_not_found");
            reply
        }
        "unrelated" => json!({"type":"result","id":1,"success":false,"error":{
            "code":"not_found","translation_key":"entity_not_found"
        }}),
        "child" => json!({"type":"result","id":1,"success":false,"error":{
            "code":"home_assistant_error","translation_domain":"websocket_api",
            "translation_key":"child_service_not_found",
            "translation_placeholders":{"domain":"notify","service":"child",
                "child_domain":"notify","child_service":"missing"}
        }}),
        "ambiguous" => {
            json!({"type":"result","id":1,"success":false,"error":{"code":"unknown_error"}})
        }
        _ => json!({"type":"result","id":1,"success":true,"result":null}),
    })
}

async fn core(pause: Option<Arc<Notify>>) -> (Server, mpsc::Receiver<Value>) {
    let (calls, received) = mpsc::channel(8);
    let ws = get(
        |State(state): State<Core>, upgrade: WebSocketUpgrade| async move {
            upgrade.on_upgrade(move |ws| socket(ws, state))
        },
    );
    let router = Router::new()
        .route(
            "/info",
            get(|| async { Json(json!({"result":"ok","data":{"supervisor":"2026.10.4"}})) }),
        )
        .route("/api/websocket", ws.clone())
        .route("/core/websocket", ws)
        .with_state(Core { calls, pause });
    (Server::start(router).await, received)
}

async fn manual(pool: &HostPool, server: &Server) -> Uuid {
    let revision = Uuid::new_v4();
    fixture_query!(execute,pool,
        "insert into home_assistant_connection (source_id,url,access_token,revision) values ($1,$2,'manual-fixture',$3)",
        Uuid::new_v4(), &server.origin, revision
    ).unwrap();
    revision
}

fn add(revision: Uuid, service: Option<&str>) -> Value {
    json!({"action":"add","name":"Home","enabled":true,"target":{
        "provider":"home_assistant","service":service,"source_revision":revision
    }})
}

fn fixture_jpeg() -> Vec<u8> {
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, 80)
        .encode(&[90; 16 * 16], 16, 16, jpeg_encoder::ColorType::Luma)
        .unwrap();
    jpeg
}

#[tokio::test]
async fn every_home_assistant_service_stays_text_only_even_with_opted_in_jpeg() {
    let db = database().await;
    let server = settings(&db.pool, None).await;
    promote(&db.pool).await;
    let (core, mut calls) = core(None).await;
    let revision = manual(&db.pool, &core).await;
    refused(
        &server,
        add(Uuid::nil(), None),
        StatusCode::CONFLICT,
        "notification_destination_changed",
    )
    .await;
    let (grant, access) = bind(Caller::Machines);
    let port = Delivery::new(db.pool.clone(), access, None, None);
    let jpeg = fixture_jpeg();
    for (service, domain, expected, receipt) in [
        (
            None,
            "persistent_notification",
            "create",
            Receipt::Delivered,
        ),
        (
            Some("notify.mobile_app_phone"),
            "notify",
            "mobile_app_phone",
            Receipt::Delivered,
        ),
        (Some("notify.lost"), "notify", "lost", Receipt::Uncertain),
    ] {
        assert_eq!(
            edit(&server, add(revision, service)).await,
            StatusCode::NO_CONTENT
        );
        let view = overview(&server).await;
        let row = &view["destinations"][0];
        assert_eq!(row["provider"], "home_assistant");
        assert_eq!(row["needs_relink"], false);
        let destination = target(row);
        let action = Uuid::new_v4().into();
        assert_eq!(
            port.deliver_with_photo(
                &grant,
                action,
                destination,
                "Finished",
                Photo::OptedInJpeg(&jpeg),
            )
            .await,
            Ok(receipt)
        );
        assert_eq!(
            calls.try_recv().unwrap(),
            json!({
                "type":"call_service","domain":domain,"service":expected,"id":1,"service_data":{"message":"Finished"}
            })
        );
        assert_eq!(
            edit(
                &server,
                json!({"action":"remove","id":row["id"],"revision":row["revision"]})
            )
            .await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            port.receipt(&grant, action, destination).await,
            Ok(Some(receipt))
        );
        assert_eq!(
            port.deliver(&grant, action, destination, Content::Printer("Finished"))
                .await,
            Ok(receipt)
        );
        assert!(calls.is_empty());
    }
}

#[tokio::test]
async fn only_a_correlated_service_refusal_proves_non_delivery() {
    let db = database().await;
    let server = settings(&db.pool, None).await;
    promote(&db.pool).await;
    let (core, mut calls) = core(None).await;
    let revision = manual(&db.pool, &core).await;
    let (grant, access) = bind(Caller::Storage);
    let port = Delivery::new(db.pool.clone(), access, None, None);
    for (service, expected) in [
        ("missing", Receipt::Failed),
        ("mismatched", Receipt::Uncertain),
        ("wrong_service", Receipt::Uncertain),
        ("wrong_domain", Receipt::Uncertain),
        ("other_key", Receipt::Uncertain),
        ("unrelated", Receipt::Uncertain),
        ("child", Receipt::Uncertain),
        ("ambiguous", Receipt::Uncertain),
    ] {
        let draft = add(revision, Some(&format!("notify.{service}")));
        assert_eq!(edit(&server, draft).await, StatusCode::NO_CONTENT);
        let row = &overview(&server).await["destinations"][0];
        let destination = target(row);
        let action = Uuid::new_v4().into();
        assert_eq!(
            port.deliver(&grant, action, destination, Content::LowSpace)
                .await,
            Ok(expected)
        );
        assert_eq!(
            port.receipt(&grant, action, destination).await,
            Ok(Some(expected))
        );
        assert_eq!(calls.try_recv().unwrap()["service"], service);
        let remove = json!({"action":"remove","id":row["id"],"revision":row["revision"]});
        assert_eq!(edit(&server, remove).await, StatusCode::NO_CONTENT);
    }
}

#[tokio::test]
async fn source_rotation_during_authentication_blocks_the_send_and_requires_relink() {
    let db = database().await;
    let server = settings(&db.pool, None).await;
    promote(&db.pool).await;
    let pause = Arc::new(Notify::new());
    let (core, mut calls) = core(Some(pause.clone())).await;
    let revision = manual(&db.pool, &core).await;
    assert_eq!(
        edit(&server, add(revision, None)).await,
        StatusCode::NO_CONTENT
    );
    let (grant, access) = bind(Caller::Machines);
    let port = Delivery::new(db.pool.clone(), access, None, None);
    let destination = port.destinations(&grant).await.unwrap()[0];
    let jpeg = fixture_jpeg();
    let next = || {
        port.deliver_with_photo(
            &grant,
            Uuid::new_v4().into(),
            destination,
            "Finished",
            Photo::OptedInJpeg(&jpeg),
        )
    };
    let (result, ()) = tokio::join!(next(), async {
        let auth = tokio::time::timeout(std::time::Duration::from_secs(5), calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auth, json!({"type":"auth","access_token":"manual-fixture"}));
        fixture_query!(
            execute,
            &db.pool,
            "update home_assistant_connection set revision=$1",
            Uuid::new_v4()
        )
        .unwrap();
        pause.notify_one();
    });
    assert_eq!(result, Ok(Receipt::Failed));
    assert_eq!(next().await, Ok(Receipt::Failed));
    assert!(calls.is_empty());
    assert_eq!(
        overview(&server).await["destinations"][0]["needs_relink"],
        true
    );
}

async fn verified_admin(ingress: &Ingress) -> prism3d_identity::ingress::VerifiedUser {
    let mut headers = header::HeaderMap::new();
    headers.insert("x-remote-user-id", ADMIN.parse().unwrap());
    headers.insert("x-remote-user-groups", "system-admin".parse().unwrap());
    headers.insert(
        "x-ingress-path",
        "/api/hassio_ingress/fixture".parse().unwrap(),
    );
    ingress.verify(SUPERVISOR.into(), &headers).await.unwrap()
}

pub(crate) async fn admin_fixture() -> (Server, prism3d_identity::ingress::VerifiedUser) {
    let (server, _) = core(None).await;
    let port = reqwest::Url::parse(&server.origin).unwrap().port().unwrap();
    (server, verified_admin(&Ingress::fixture(port)).await)
}

#[tokio::test]
async fn app_uses_verified_ingress_and_the_supervisor_socket_without_local_credentials() {
    let db = database().await;
    let (core, mut calls) = core(None).await;
    let port = reqwest::Url::parse(&core.origin).unwrap().port().unwrap();
    let ingress = Ingress::fixture(port);
    let (binding, _) = bind_source_bindings();
    let routes = supervisor_settings_routes(
        db.pool.clone(),
        ingress.clone(),
        None,
        Reach::default(),
        Arc::new(super::super::NoPlaceBindings),
        binding,
    )
    .await
    .unwrap();
    let browser = test_support::HostDatabase::start_sqlite().await;
    crate::support::user(&browser.pool, &[]).await;
    let unsigned = Server::start(routes.clone())
        .await
        .with_session(&browser.pool)
        .await;
    assert_eq!(
        request(&unsigned, Method::GET)
            .header("x-prism3d-role", "admin")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let verified = verified_admin(&ingress).await;
    let server = Server::start(routes.layer(Extension(verified)))
        .await
        .with_session(&browser.pool)
        .await;
    let stale = request(&server, Method::GET)
        .header("x-filament-if-profile", Uuid::nil().to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::FORBIDDEN);
    let view = overview(&server).await;
    let revision = serde_json::from_value(view["source_revision"].clone()).unwrap();
    assert_eq!(
        edit(&server, add(revision, None)).await,
        StatusCode::NO_CONTENT
    );
    let (grant, access) = bind(Caller::Storage);
    let delivery = Delivery::new(db.pool.clone(), access, None, Some(ingress));
    let destination = delivery.destinations(&grant).await.unwrap()[0];
    assert_eq!(
        delivery
            .deliver(
                &grant,
                Uuid::new_v4().into(),
                destination,
                Content::LowSpace
            )
            .await,
        Ok(Receipt::Delivered)
    );
    assert_eq!(
        calls.try_recv().unwrap()["domain"],
        "persistent_notification"
    );
    let tokens: i64 = fixture_query!(
        &db.pool,
        query_scalar,
        fetch_one,
        "select count(access_token) from home_assistant_connection"
    )
    .unwrap();
    assert_eq!(tokens, 0);
}
