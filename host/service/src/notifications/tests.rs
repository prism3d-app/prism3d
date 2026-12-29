mod attachments;
mod ledger;

use axum::body::Bytes;
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use axum::{
    Json, Router,
    routing::{post, put},
};
use prism3d_contracts::host::notifications_v1::bind;
use serde_json::{Value, json};
use test_support::HostDatabase;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};

use super::*;

struct Request {
    headers: HeaderMap,
    body: Value,
    jpeg: Option<(String, Bytes)>,
    reply: oneshot::Sender<Response>,
}

async fn publish(
    State(calls): State<mpsc::Sender<Request>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (reply, answer) = oneshot::channel();
    calls
        .send(Request {
            headers,
            body,
            jpeg: None,
            reply,
        })
        .await
        .unwrap();
    answer
        .await
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

async fn upload(
    State(calls): State<mpsc::Sender<Request>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let (reply, answer) = oneshot::channel();
    calls
        .send(Request {
            headers,
            body: Value::Null,
            jpeg: Some((uri.to_string(), bytes)),
            reply,
        })
        .await
        .unwrap();
    answer
        .await
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

struct Fixture {
    db: HostDatabase,
    endpoint: String,
    calls: mpsc::Receiver<Request>,
    task: tokio::task::JoinHandle<std::io::Result<()>>,
    key: Arc<SettingsKey>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    async fn start() -> Self {
        let db = HostDatabase::start().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (sender, calls) = mpsc::channel(4);
        let router = Router::new()
            .route("/", post(publish))
            .route("/{topic}", put(upload))
            .with_state(sender);
        let task = tokio::spawn(async move { axum::serve(listener, router).await });
        let key = Arc::new(SettingsKey::from_hex(&"ab".repeat(32)).unwrap());
        Self {
            db,
            endpoint,
            calls,
            task,
            key,
        }
    }

    async fn target(&self, token: Option<&str>) -> Destination {
        self.target_at(&self.endpoint, token).await
    }

    async fn target_at(&self, endpoint: &str, token: Option<&str>) -> Destination {
        let ntfy: Ntfy = serde_json::from_value(json!({
            "server":endpoint, "topic":"fixture", "token":token
        }))
        .unwrap();
        let id = Uuid::new_v4();
        let target = store::Target {
            sealed_ntfy: Some(ntfy.seal(id, &self.key).unwrap()),
            source_revision: None,
            notify_service: None,
        };
        let mut tx = self.db.pool.begin().await.unwrap();
        store::add(&mut tx, id, "Test", true, target).await.unwrap();
        tx.commit().await.unwrap();
        let (host, grant) = self.register(Caller::Storage);
        host.destinations(&grant)
            .await
            .unwrap()
            .into_iter()
            .find(|d| Uuid::from(d.id) == id)
            .unwrap()
    }

    fn register(&self, caller: Caller) -> (Delivery, Grant) {
        let (grant, access) = bind(caller);
        (
            Delivery::new(self.db.pool.clone(), access, Some(self.key.clone()), None),
            grant,
        )
    }

    async fn receive(&mut self) -> Request {
        timeout(Duration::from_secs(5), self.calls.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

fn ack() -> Response {
    Json(json!({"event":"message","topic":"fixture","id":"fake-123"})).into_response()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn a_mounted_storage_outage_uses_the_shared_sender_without_exposing_the_root() {
    use crate::storage::Mount;

    let mut fixture = Fixture::start().await;
    fixture.target(None).await;
    let disk = tempfile::tempdir().unwrap();
    let private = disk.path().canonicalize().unwrap().join("private");
    let mount = Mount::settings_only(None, |name| {
        (name == "PRISM3D_STORAGE_DIR").then(|| private.clone())
    })
    .await
    .unwrap();
    tokio::fs::rename(private.join("local"), private.join("disconnected"))
        .await
        .unwrap();
    let pool = fixture.db.pool.clone();
    let key = Some(fixture.key.clone());
    mount.start_warnings(pool.clone(), key.clone(), None);
    mount.clone().start_warnings(pool, key, None);
    let call = fixture.receive().await;
    assert_eq!(
        call.body,
        json!({
            "topic":"fixture",
            "message":"Prism3D: A Storage destination is unavailable. Check Storage settings."
        })
    );
    // Run the same episode through a fresh registration while the original
    // request is in flight. Even a lost reply cannot authorize another send.
    let (sender, grant) = fixture.register(Caller::Storage);
    let worker = prism3d_storage::registry::WarningWorker::new(
        mount.registry.clone(),
        Arc::new(sender.for_warnings(mount.registry.warning_claims())),
        grant,
    );
    timeout(Duration::from_secs(5), worker.sweep())
        .await
        .unwrap();
    assert!(fixture.calls.is_empty());
    // A recovery can commit even though ntfy has not yet acknowledged.
    tokio::fs::rename(private.join("disconnected"), private.join("local"))
        .await
        .unwrap();
    timeout(Duration::from_secs(5), worker.sweep())
        .await
        .unwrap();
    call.reply.send(ack()).unwrap();

    // Without a committed recovery, the first receipt would suppress this
    // second outage. The original delivery need not finish before recovery.
    tokio::fs::rename(private.join("local"), private.join("disconnected"))
        .await
        .unwrap();
    let (_, ()) = tokio::join!(worker.sweep(), async {
        let second = fixture.receive().await;
        assert_eq!(second.body, call.body);
        second.reply.send(ack()).unwrap();
    });
    assert!(fixture.calls.is_empty());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn a_recovery_marker_keeps_storage_usable_without_starting_delivery() {
    use crate::storage::Mount;

    let fixture = Fixture::start().await;
    let disk = tempfile::tempdir().unwrap();
    let directory = disk.path().canonicalize().unwrap().join("storage");
    let lookup = |name: &str| (name == "PRISM3D_STORAGE_DIR").then(|| directory.clone());
    let original = Mount::settings_only(None, lookup).await.unwrap();
    let installation = original.installation;
    drop(original);
    let marker = directory.join("warnings.suspended");
    tokio::fs::write(&marker, []).await.unwrap();
    let paused = Mount::settings_only(None, lookup).await.unwrap();
    tokio::fs::remove_file(marker).await.unwrap();
    assert!(!paused.start_warnings(fixture.db.pool.clone(), None, None));
    assert_eq!(paused.registry.installation().await.unwrap(), installation);
    drop(paused);
    let resumed = Mount::settings_only(None, lookup).await.unwrap();
    assert!(resumed.start_warnings(fixture.db.pool.clone(), None, None));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn a_closed_storage_action_cannot_commit_a_new_host_receipt() {
    let fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let disk = tempfile::tempdir().unwrap();
    let private = disk.path().canonicalize().unwrap().join("storage");
    let mount = crate::storage::Mount::settings_only(None, |name| {
        (name == "PRISM3D_STORAGE_DIR").then(|| private.clone())
    })
    .await
    .unwrap();
    let (sender, grant) = fixture.register(Caller::Storage);
    let sender = sender.for_warnings(mount.registry.warning_claims());
    let missing = Uuid::new_v4().into();
    assert_eq!(
        sender
            .deliver(&grant, missing, destination, Content::LowSpace)
            .await,
        Err(Error::Changed)
    );
    assert_eq!(sender.receipt(&grant, missing, destination).await, Ok(None));
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn storage_can_deliver_without_machines_but_cannot_supply_private_text() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(Some("fixture-token")).await;
    let action = Uuid::new_v4().into();
    let (host, grant) = fixture.register(Caller::Storage);
    let (_, foreign) = fixture.register(Caller::Storage);
    assert_eq!(host.destinations(&foreign).await, Err(Error::Forbidden));
    assert_eq!(
        host.receipt(&foreign, action, destination).await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        host.deliver(&foreign, action, destination, Content::LowSpace)
            .await,
        Err(Error::Forbidden)
    );
    assert_eq!(
        host.deliver(
            &grant,
            action,
            destination,
            Content::Printer("/private/path")
        )
        .await,
        Err(Error::Forbidden)
    );
    assert_eq!(host.receipt(&grant, action, destination).await, Ok(None));
    let deliver = host.deliver(&grant, action, destination, Content::LowSpace);
    let (result, ()) = tokio::join!(deliver, async {
        let call = fixture.receive().await;
        assert_eq!(call.headers[header::AUTHORIZATION], "Bearer fixture-token");
        assert_eq!(call.headers[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            call.body,
            json!({"topic":"fixture","message":"Prism3D: Storage space is low. Check Storage settings."})
        );
        assert_eq!(
            host.receipt(&grant, action, destination).await,
            Ok(Some(Receipt::Uncertain))
        );
        // A second call while the first is waiting must not publish.
        assert_eq!(
            host.deliver(&grant, action, destination, Content::LowSpace)
                .await,
            Ok(Receipt::Uncertain)
        );
        call.reply.send(ack()).unwrap();
    });
    assert_eq!(result, Ok(Receipt::Delivered));
    let (restarted, new) = fixture.register(Caller::Storage);
    assert_eq!(
        restarted
            .deliver(&new, action, destination, Content::LowSpace)
            .await,
        Ok(Receipt::Delivered)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn a_full_storage_share_cannot_consume_machine_receipts() {
    let mut fixture = Fixture::start().await;
    let target = fixture.target(None).await;
    let pool = &fixture.db.pool;
    let mut tx = pool.begin().await.unwrap();
    for chunk in 0..128_u128 {
        let mut seed = sea_query::Query::insert();
        seed.into_table("notification_receipts").columns([
            "caller",
            "action_id",
            "destination_id",
            "revision",
            "outcome",
        ]);
        for index in 0..128 {
            seed.values_panic([
                "storage".into(),
                Uuid::from_u128(chunk * 128 + index).into(),
                Uuid::from(target.id).into(),
                Uuid::from(target.revision).into(),
                "uncertain".into(),
            ]);
        }
        prism3d_host_db::query_tx!(&mut tx, seed, query_with, execute).unwrap();
    }
    let update = sea_query::Query::update()
        .table("notification_ledger")
        .value("claimed", 16_384_i64)
        .take();
    prism3d_host_db::query_tx!(&mut tx, update, query_with, execute).unwrap();
    tx.commit().await.unwrap();
    let (storage, grant) = fixture.register(Caller::Storage);
    let next = Uuid::new_v4().into();
    assert_eq!(
        storage
            .deliver(&grant, next, target, Content::LowSpace)
            .await,
        Err(Error::LedgerFull)
    );
    assert_eq!(storage.receipt(&grant, next, target).await, Ok(None));
    assert_eq!(
        storage.receipt(&grant, Uuid::nil().into(), target).await,
        Ok(Some(Receipt::Uncertain))
    );
    let (machines, grant) = fixture.register(Caller::Machines);
    let send = machines.deliver(&grant, next, target, Content::Printer("Started"));
    let (result, ()) = tokio::join!(send, async {
        let call = fixture.receive().await;
        assert_eq!(call.body["message"], "Started");
        call.reply.send(ack()).unwrap();
    });
    assert_eq!(result, Ok(Receipt::Delivered));
}

#[tokio::test]
async fn full_ledger_blocks_new_claims_but_reconciles_old_ones_across_registration() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Storage);
    let near_limit = sea_query::Query::update()
        .table("notification_ledger")
        .value("claimed", 36_863_i64)
        .take();
    prism3d_host_db::query_pool!(&fixture.db.pool, near_limit, query_with, execute).unwrap();
    let last = Uuid::new_v4().into();
    let next = Uuid::new_v4().into();
    let send = host.deliver(&grant, last, destination, Content::LowSpace);
    let (result, ()) = tokio::join!(send, async {
        let call = fixture.receive().await;
        let denied = host
            .deliver(&grant, next, destination, Content::LowSpace)
            .await;
        assert_eq!(denied, Err(Error::LedgerFull));
        call.reply.send(ack()).unwrap();
    });
    assert_eq!(result, Ok(Receipt::Delivered));
    let (restarted, fresh) = fixture.register(Caller::Storage);
    assert_eq!(restarted.receipt(&fresh, next, destination).await, Ok(None));
    assert_eq!(
        restarted.receipt(&fresh, last, destination).await,
        Ok(Some(Receipt::Delivered))
    );
    assert_eq!(
        restarted
            .deliver(&fresh, last, destination, Content::LowSpace)
            .await,
        Ok(Receipt::Delivered)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn racing_attempts_have_one_winner_per_caller_action_and_destination() {
    let mut fixture = Fixture::start().await;
    let first = fixture.target(None).await;
    let second = fixture.target(None).await;
    let action = Uuid::new_v4().into();
    let (printer, grant) = fixture.register(Caller::Machines);
    let (storage, warnings) = fixture.register(Caller::Storage);
    let send =
        |destination| printer.deliver(&grant, action, destination, Content::Printer("Started"));
    let mut wave = Box::pin(async {
        tokio::join!(
            send(first),
            send(first),
            send(second),
            storage.deliver(&warnings, action, first, Content::StorageUnavailable)
        )
    });
    let mut started = 0;
    let mut unavailable = 0;
    let (a, b, c, d) = loop {
        tokio::select! {
            done = &mut wave => break done,
            call = fixture.receive() => {
                assert!(!call.headers.contains_key(header::AUTHORIZATION));
                match call.body["message"].as_str() {
                    Some("Started") => started += 1,
                    Some("Prism3D: A Storage destination is unavailable. Check Storage settings.") => unavailable += 1,
                    other => panic!("unexpected payload {other:?}"),
                }
                call.reply.send(ack()).unwrap();
            }
        }
    };
    assert_eq!((started, unavailable), (2, 1));
    assert!([a, b].contains(&Ok(Receipt::Delivered)));
    assert!(
        [a, b]
            .iter()
            .all(|r| matches!(r, Ok(Receipt::Uncertain | Receipt::Delivered)))
    );
    assert_eq!((c, d), (Ok(Receipt::Delivered), Ok(Receipt::Delivered)));
}

#[tokio::test]
async fn interrupted_send_survives_restart_and_never_holds_the_writer_or_resends() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let action = Uuid::new_v4().into();
    let (host, grant) = fixture.register(Caller::Machines);
    let mut pending = host.deliver(&grant, action, destination, Content::Printer("Finished"));
    let _lost = tokio::select! {
        call = fixture.receive() => call,
        result = &mut pending => panic!("unexpected early delivery {result:?}"),
    };
    let mut tx = fixture.db.pool.begin().await.unwrap();
    assert!(
        store::change(
            &mut tx,
            destination.id.into(),
            destination.revision.into(),
            Some(false)
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
    drop(pending);
    drop(host);
    let path = fixture.db.sqlite_path().unwrap_or_default();
    let reopened = Pool::connect(fixture.db.postgres_url(), &path)
        .await
        .unwrap();
    let (grant, access) = bind(Caller::Machines);
    let host = Delivery::new(reopened, access, Some(fixture.key.clone()), None);
    assert!(host.destinations(&grant).await.unwrap().is_empty());
    assert_eq!(
        host.deliver(&grant, action, destination, Content::Printer("Finished"))
            .await,
        Ok(Receipt::Uncertain)
    );
    let changed = Destination {
        revision: Uuid::new_v4().into(),
        ..destination
    };
    assert_eq!(
        host.deliver(&grant, action, changed, Content::Printer("Finished"))
            .await,
        Err(Error::Changed)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn a_provider_timeout_is_uncertain_and_does_not_authorize_replay() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let action = Uuid::new_v4().into();
    let (host, grant) = fixture.register(Caller::Storage);
    let mut pending = host.deliver(&grant, action, destination, Content::LowSpace);
    let _unanswered = tokio::select! {
        call = fixture.receive() => call,
        result = &mut pending => panic!("unexpected early delivery {result:?}"),
    };
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11)).await;
    tokio::time::resume();
    assert_eq!(pending.await, Ok(Receipt::Uncertain));
    assert_eq!(
        host.deliver(&grant, action, destination, Content::LowSpace)
            .await,
        Ok(Receipt::Uncertain)
    );
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn no_redirect_or_retry_on_bad_or_ambiguous_ntfy_replies() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (host, grant) = fixture.register(Caller::Machines);
    for (response, expected) in [
        (StatusCode::UNAUTHORIZED.into_response(), Receipt::Failed),
        (
            StatusCode::TOO_MANY_REQUESTS.into_response(),
            Receipt::Failed,
        ),
        (Redirect::temporary("/").into_response(), Receipt::Uncertain),
        ("not JSON".into_response(), Receipt::Uncertain),
        (vec![0u8; 33000].into_response(), Receipt::Uncertain),
        (
            Json(json!({"topic":"elsewhere","id":"fake","event":"message"})).into_response(),
            Receipt::Uncertain,
        ),
        (ack(), Receipt::Delivered),
    ] {
        let action = Uuid::new_v4().into();
        let send = host.deliver(&grant, action, destination, Content::Printer("Started"));
        let (result, ()) = tokio::join!(send, async {
            fixture.receive().await.reply.send(response).unwrap();
        });
        assert_eq!(result, Ok(expected));
        assert_eq!(
            host.receipt(&grant, action, destination).await,
            Ok(Some(expected))
        );
        assert!(fixture.calls.is_empty());
    }
}

#[tokio::test]
async fn invalid_content_or_lost_authority_never_creates_a_receipt() {
    let fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    let (mut host, grant) = fixture.register(Caller::Machines);
    let action = Uuid::new_v4().into();
    for text in [" ", "a\0b", &"x".repeat(4097)] {
        assert_eq!(
            host.deliver(&grant, action, destination, Content::Printer(text))
                .await,
            Err(Error::Invalid)
        );
    }
    assert_eq!(
        host.deliver(&grant, action, destination, Content::LowSpace)
            .await,
        Err(Error::Forbidden)
    );
    assert_eq!(host.receipt(&grant, action, destination).await, Ok(None));
    host.sender.key = None;
    assert_eq!(
        host.deliver(&grant, action, destination, Content::Printer("Started"))
            .await,
        Ok(Receipt::Failed)
    );
    assert!(fixture.calls.is_empty());
    match &fixture.db.pool {
        Pool::Sqlite(db) => db.close().await,
        Pool::Postgres(db) => db.close().await,
    }
    assert_eq!(
        host.receipt(&grant, action, destination).await,
        Err(Error::Unavailable)
    );
}
