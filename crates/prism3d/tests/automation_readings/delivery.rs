//! Release composition with real Host authorization, Settings, sender and
//! receipt ledger. The only external peer is a loopback ntfy endpoint.

use super::*;
use automations_service::ReceiptPage;
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use prism3d_contracts::automations_v1::ConditionResult;
use prism3d_host::{
    SettingsKey,
    notifications::automation::{HistoryHold, Lineage},
};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::timeout,
};
use tower::ServiceExt;

#[path = "delivery_dryers.rs"]
mod dryers;
#[path = "delivery_source.rs"]
mod source;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "delivery_storage.rs"]
mod storage;

const SETTINGS: &str = "/api/settings/notifications";
const WAIT: Duration = Duration::from_secs(10);

struct RequestToNtfy {
    body: Value,
    reply: oneshot::Sender<Response>,
}

async fn ntfy(
    State(calls): State<mpsc::Sender<RequestToNtfy>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(headers["authorization"], "Bearer fixture-token");
    let (reply, answer) = oneshot::channel();
    calls.send(RequestToNtfy { body, reply }).await.unwrap();
    answer
        .await
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

struct Provider {
    address: String,
    calls: mpsc::Receiver<RequestToNtfy>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Provider {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (tx, calls) = mpsc::channel(4);
        let router = Router::new().route("/", post(ntfy)).with_state(tx);
        Self {
            address,
            calls,
            task: tokio::spawn(async move { axum::serve(listener, router).await }),
        }
    }

    async fn receive(&mut self) -> RequestToNtfy {
        timeout(WAIT, self.calls.recv()).await.unwrap().unwrap()
    }

    async fn accept(&mut self, message: &str) {
        let call = self.receive().await;
        assert_eq!(call.body, json!({"topic":"bench","message":message}));
        call.reply.send(ack()).unwrap();
    }

    fn silent(&mut self) {
        assert!(matches!(
            self.calls.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
    }
}

impl Drop for Provider {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn ack() -> Response {
    Json(json!({"event":"message","topic":"bench","id":"fixture"})).into_response()
}

struct Witness {
    clock: Clock,
    host: Arc<RwLock<History>>,
    admission: Arc<RwLock<Admission>>,
}

impl Lineage for Witness {
    fn hold(&self) -> Result<HistoryHold, Error> {
        let hold = self
            .host
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        Ok(HistoryHold::new(*hold, hold))
    }
}

impl Deployment for Witness {
    fn custody(&self) -> Result<Custody, Error> {
        let hold = self
            .admission
            .clone()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        Ok(Custody::from_guard(mount(), *hold, hold))
    }

    fn now(&self) -> DateTime<Utc> {
        self.clock.now()
    }
}

struct Release {
    site: Site,
    installation: Installation,
    product: ReleaseProduct,
    settings: Router,
    key: Arc<SettingsKey>,
    witness: Arc<Witness>,
}

impl Release {
    async fn new(product: ReleaseProduct) -> Self {
        let site = Site::new().await;
        let w = &site.workshop;
        let key = SettingsKey::from_hex(&"3a".repeat(32)).unwrap();
        let key = Arc::new(
            prism3d_host::checked_settings_key(&w.people.pool, Some(key), false)
                .await
                .unwrap()
                .unwrap(),
        );
        let settings = prism3d_host::settings_routes(
            &w.people,
            Some(key.clone()),
            prism3d_host::Reach::default(),
            prism3d_host::HomeAssistantMonitor::start_without_filament(&w.people.pool)
                .await
                .unwrap(),
        );
        let witness = Arc::new(Witness {
            clock: Clock(w.clock.clone()),
            host: Arc::new(RwLock::new(host_history())),
            admission: Arc::new(RwLock::new(Admission::Live)),
        });
        Self {
            site,
            installation: Installation::new(product),
            product,
            settings,
            key,
            witness,
        }
    }

    async fn open(&self) -> Runtime {
        self.site
            .open_with(&self.installation, |config| {
                config.host_history = host_history();
                config.deployment = self.witness.clone();
                config.delivery = NotificationDelivery::Host {
                    key: Some(self.key.clone()),
                    lineage: self.witness.clone(),
                };
                if self.product == ReleaseProduct::Filament {
                    config.machines = None;
                }
                if self.product == ReleaseProduct::Printers {
                    config.filament = None;
                    config.capture = None;
                }
            })
            .await
    }

    async fn request(&self, edit: Option<Value>) -> Response {
        request(&self.settings, &self.site.workshop, SETTINGS, edit).await
    }

    async fn selections(&self) -> Vec<Destination> {
        let response = self.request(None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 8192).await.unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        value["destinations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| Destination {
                id: DestinationId(serde_json::from_value(row["id"].clone()).unwrap()),
                revision: DestinationRevision(
                    serde_json::from_value(row["revision"].clone()).unwrap(),
                ),
            })
            .collect()
    }

    async fn add(&self, provider: &Provider, enabled: bool) -> Destination {
        let result = self.request(Some(json!({
            "action":"add", "name":"Bench", "enabled": enabled,
            "target":{"provider":"ntfy", "server":provider.address, "topic":"bench", "token":"fixture-token"}
        }))).await;
        assert_eq!(result.status(), StatusCode::NO_CONTENT);
        self.selections().await[0]
    }

    async fn disable(&self, destination: Destination) -> StatusCode {
        self.request(Some(json!({
            "action":"enable", "id":destination.id.0, "revision":destination.revision.0, "enabled":false
        }))).await.status()
    }
}

async fn request(router: &Router, w: &Workshop, path: &str, put: Option<Value>) -> Response {
    let mut request = Request::builder()
        .method(if put.is_some() { "PUT" } else { "GET" })
        .uri(path)
        .header("cookie", &w.other_headers["cookie"]);
    let body = if let Some(input) = put {
        request = request.header("content-type", "application/json");
        Body::from(input.to_string())
    } else {
        Body::empty()
    };
    router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
}

fn host_history() -> History {
    History {
        timeline: id(990).into(),
        ..mount().history
    }
}

fn to(mut rule: Rule, destination: Destination) -> Rule {
    rule.notify = destination;
    rule
}

#[tokio::test]
async fn standalone_filament_sends_ntfy_for_drying_once_and_does_not_accept_a_changed_recipient() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    assert_eq!(
        runtime
            .rules()
            .save(&w.admin, JOB, None, to(job(), destination))
            .await,
        Err(Problem::Missing.into())
    );
    let active = runtime
        .rules()
        .save(&w.admin, DRYING, None, to(drying(), destination))
        .await
        .unwrap();
    drop(runtime);
    release.site.finish_drying().await;
    let runtime = release.open().await;
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        provider.accept("Prism3D: An automation matched a completed drying session."),
    );
    assert_eq!(result, Ok(None));
    drop(runtime);
    let runtime = release.open().await;
    runtime.reconcile().await.unwrap();
    let runs = runtime.rules().history(&w.other, DRYING).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(release.disable(destination).await, StatusCode::NO_CONTENT);
    assert_ne!(release.selections().await[0], destination);
    assert_eq!(
        runtime
            .rules()
            .save(
                &w.other,
                DRYING,
                Some(active.revision),
                to(drying(), destination)
            )
            .await,
        Err(Problem::Missing.into())
    );
    release.site.complete(53, 2).await;
    runtime.reconcile().await.unwrap();
    assert_eq!(
        runtime.rules().list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(
        runtime.rules().history(&w.other, DRYING).await.unwrap(),
        runs
    );
    provider.silent();
}

#[tokio::test]
async fn job_and_sustained_reading_share_the_sender_across_restart() {
    let release = Release::new(ReleaseProduct::Workshop).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    for (id, rule) in [(JOB, job()), (RULE, rule(2))] {
        runtime
            .rules()
            .save(&w.admin, id, None, to(rule, destination))
            .await
            .unwrap();
    }
    w.sample(1, Some(62.)).await;
    assert_eq!(runtime.reconcile().await, Ok(Some(at(3))));
    provider.silent();
    release.site.finish_job().await;
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        provider.accept("Prism3D: An automation matched a finished job.")
    );
    assert_eq!(result, Ok(Some(at(3))));
    drop(runtime);
    w.sample(3, Some(70.)).await;
    let runtime = release.open().await;
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        provider.accept("Prism3D: An automation matched a measured reading.")
    );
    assert_eq!(result, Ok(None));
    runtime.reconcile().await.unwrap();
    provider.silent();
}

#[tokio::test]
async fn printers_notifies_for_a_machine_job_without_any_sensor_registration() {
    let release = Release::new(ReleaseProduct::Printers).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    runtime
        .rules()
        .save(&w.admin, JOB, None, to(job(), destination))
        .await
        .unwrap();
    assert_eq!(
        runtime
            .rules()
            .save(&w.admin, DRYING, None, to(drying(), destination))
            .await,
        Err(Problem::Missing.into())
    );
    release.site.finish_job().await;
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        provider.accept("Prism3D: An automation matched a finished job.")
    );
    assert_eq!(result, Ok(None));
    drop(runtime);
    let runtime = release.open().await;
    assert_eq!(runtime.reconcile().await, Ok(None));
    let runs = runtime.rules().history(&w.other, JOB).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].evaluation.fact.id, FactId(id(51)));
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    provider.silent();
}

#[tokio::test]
async fn a_restarted_drying_rule_sends_only_for_fresh_authorized_humidity_at_completion() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let shelf = release.site.shelf_for(DRYING).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    let mut rule = to(drying(), destination);
    rule.condition = Some(conditions::SHELF);
    runtime
        .rules()
        .save(&w.admin, DRYING, None, rule)
        .await
        .unwrap();
    verify_negative_humidity(&release.site, &shelf, &runtime).await;
    provider.silent();
    release
        .site
        .publish(&shelf, conditions::sample(68, Some(30.1)))
        .await;
    release.site.complete(57, 128).await;
    release
        .site
        .publish(&shelf, conditions::sample(129, Some(10.)))
        .await;
    w.clock.store(200, Ordering::SeqCst);
    drop(runtime);
    // A rule-owner restart retains the original Recorder's window. An actual
    // Recorder rebuild remains fail closed (conditions.rs).
    let runtime = release.open().await;
    let preview = runtime.rules().preview(&w.other, DRYING).await.unwrap();
    assert_eq!(preview.len(), 1);
    assert_eq!(preview[0].fact.at, at(128));
    assert_eq!(
        preview[0].condition,
        Some(ConditionResult::Passed(conditions::evidence(
            68,
            Evidence::Measured(30.1)
        )))
    );
    assert_eq!(preview[0].decision, Decision::Notify);
    provider.silent();
    let (result, ()) = tokio::join!(
        runtime.reconcile(),
        provider.accept("Prism3D: An automation matched a completed drying session.")
    );
    assert_eq!(result, Ok(None));
    drop(runtime);
    let runtime = release.open().await;
    assert_eq!(runtime.reconcile().await, Ok(None));
    let runs = runtime.rules().history(&w.other, DRYING).await.unwrap();
    assert_eq!(runs.len(), 6);
    assert_eq!(runs[5].evaluation, preview[0]);
    assert_eq!(
        runs[5].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    provider.silent();
}

async fn verify_negative_humidity(site: &Site, shelf: &ProducerGrant, runtime: &Runtime) {
    let w = &site.workshop;
    for (time, reading) in [(2, Some(30.)), (3, None), (5, Some(20.)), (6, Some(82.))] {
        site.publish(shelf, conditions::sample(time, reading)).await;
    }
    w.clock.store(70, Ordering::SeqCst);
    let measured = |time, value| conditions::evidence(time, Evidence::Measured(value));
    let cases = [
        (1, ConditionResult::Missing, Skip::Unknown),
        (
            2,
            ConditionResult::NotAbove(measured(2, 30.)),
            Skip::ConditionFalse,
        ),
        (
            3,
            ConditionResult::Unavailable(conditions::evidence(3, Evidence::Unknown)),
            Skip::Unknown,
        ),
        (
            5,
            ConditionResult::NotAbove(measured(5, 20.)),
            Skip::ConditionFalse,
        ),
        (67, ConditionResult::Stale(measured(6, 82.)), Skip::Unknown),
    ];
    let api = runtime.rules();
    for (i, (time, expected, reason)) in cases.into_iter().enumerate() {
        site.complete(52 + i as u128, time).await;
        let preview = api.preview(&w.other, DRYING).await.unwrap();
        assert_eq!(preview.len(), 1);
        assert_eq!(preview[0].condition, Some(expected));
        assert_eq!(preview[0].decision, Decision::Skip(reason));
        assert_eq!(runtime.reconcile().await, Ok(None));
        let runs = api.history(&w.other, DRYING).await.unwrap();
        assert_eq!(runs.len(), i + 1);
        assert_eq!(runs[i].evaluation, preview[0]);
        assert_eq!(runs[i].delivery, None);
    }
}

async fn wait_for_accepted_receipt(pool: &prism3d_host::HostPool) {
    let sql = "select outcome from notification_receipts where caller='automations'";
    loop {
        let outcome: Option<String> = match pool {
            prism3d_host::HostPool::Sqlite(db) => sqlx::query_scalar(sql).fetch_optional(db).await,
            prism3d_host::HostPool::Postgres(db) => {
                sqlx::query_scalar(sql).fetch_optional(db).await
            }
        }
        .unwrap();
        if outcome.as_deref() == Some("delivered") {
            return;
        }
        tokio::task::yield_now().await;
    }
}

fn unresolved(lookup_errors: Vec<(ActionId, Error)>) -> ReceiptPage {
    ReceiptPage {
        settled: 0,
        unresolved: 1,
        lookup_errors,
        next: None,
    }
}

// Model independently surviving receipt data for the wrong revision or
// another caller. Only the test fixture can rewrite the owner record.
async fn seed_receipt_identity(pool: &prism3d_host::HostPool, caller: &str, revision: Uuid) {
    let sql = "update notification_receipts set caller=$1, revision=$2";
    match pool {
        prism3d_host::HostPool::Sqlite(db) => {
            assert_eq!(
                sqlx::query(sql)
                    .bind(caller)
                    .bind(revision)
                    .execute(db)
                    .await
                    .unwrap()
                    .rows_affected(),
                1
            );
        }
        prism3d_host::HostPool::Postgres(db) => {
            assert_eq!(
                sqlx::query(sql)
                    .bind(caller)
                    .bind(revision)
                    .execute(db)
                    .await
                    .unwrap()
                    .rows_affected(),
                1
            );
        }
    }
}

async fn check_receipt_lineage(
    release: &Release,
    runtime: &mut Runtime,
    action: ActionId,
    original: Destination,
) {
    *release.witness.admission.write().await = Admission::Recovery;
    *release.witness.host.write().await = History {
        timeline: id(991).into(),
        ..host_history()
    };
    assert_eq!(
        runtime.reconcile_receipts(None).await,
        Ok(unresolved(vec![(action, Problem::Gap.into())]))
    );
    *release.witness.host.write().await = host_history();
    let pool = &release.site.workshop.people.pool;
    seed_receipt_identity(pool, "automations", id(992)).await;
    assert_eq!(
        runtime.reconcile_receipts(None).await,
        Ok(unresolved(vec![(action, Problem::Missing.into())]))
    );
    seed_receipt_identity(pool, "machines", original.revision.0).await;
    assert_eq!(
        runtime.reconcile_receipts(None).await,
        Ok(unresolved(vec![]))
    );
    seed_receipt_identity(pool, "automations", original.revision.0).await;
    assert_eq!(
        runtime.reconcile_receipts(None).await,
        Ok(ReceiptPage {
            settled: 1,
            unresolved: 0,
            lookup_errors: vec![],
            next: None
        })
    );
}

#[tokio::test]
async fn cancelled_after_host_acceptance_reconciles_the_original_disabled_revision_in_recovery() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    let saved = runtime
        .rules()
        .save(&w.admin, DRYING, None, to(drying(), destination))
        .await
        .unwrap();
    release.site.finish_drying().await;
    let mut pass = Box::pin(runtime.reconcile());
    let call = tokio::select! {
        result = &mut pass => panic!("delivery did not start: {result:?}"),
        call = provider.receive() => call,
    };
    assert_eq!(release.disable(destination).await, StatusCode::CONFLICT);
    let block = w.block_settlement().await;
    call.reply.send(ack()).unwrap();
    timeout(WAIT, async {
        tokio::select! {
            result = &mut pass => panic!("settlement escaped the owner fence: {result:?}"),
            () = wait_for_accepted_receipt(&w.people.pool) => {}
        }
    })
    .await
    .unwrap();
    drop(pass);
    block.release().await;
    let runs = runtime.rules().history(&w.other, DRYING).await.unwrap();
    let action = runs[0].delivery.unwrap();
    assert_eq!(action.outcome, OutcomeOfDelivery::Uncertain);
    assert_eq!(release.disable(destination).await, StatusCode::NO_CONTENT);
    runtime
        .rules()
        .save(
            &w.other,
            DRYING,
            Some(saved.revision),
            Rule {
                mode: Mode::Disabled,
                ..saved.rule
            },
        )
        .await
        .unwrap();
    drop(runtime);
    let mut runtime = release.open().await;
    check_receipt_lineage(&release, &mut runtime, action.action, destination).await;
    assert_eq!(runtime.reconcile().await, Err(Problem::Gap.into()));
    assert_eq!(
        runtime.rules().history(&w.other, DRYING).await.unwrap()[0]
            .delivery
            .unwrap()
            .outcome,
        OutcomeOfDelivery::Delivered,
    );
    provider.silent();
}

#[tokio::test]
async fn timeout_preserves_one_unresolved_action_and_revocation_prevents_the_next_send() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, true).await;
    let shelf = release.site.shelf_for(DRYING).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    runtime
        .rules()
        .save(
            &w.admin,
            DRYING,
            None,
            Rule {
                condition: Some(conditions::SHELF),
                ..to(drying(), destination)
            },
        )
        .await
        .unwrap();
    release
        .site
        .publish(&shelf, conditions::sample(1, Some(60.)))
        .await;
    release.site.finish_drying().await;
    w.clock.store(1, Ordering::SeqCst);
    let mut pass = Box::pin(runtime.reconcile());
    let call = tokio::select! {
        result = &mut pass => panic!("delivery did not start: {result:?}"),
        call = provider.receive() => call,
    };
    // Cross the rule's five-second deadline, not the Host sender's longer
    // deadline. Resume time before database settlement.
    tokio::time::pause();
    tokio::time::advance(Duration::from_millis(5_001)).await;
    let progress = futures::poll!(&mut pass);
    tokio::time::resume();
    // Even a successful response now must not settle the expired attempt.
    let _late_reply = call.reply.send(ack());
    let result = match progress {
        std::task::Poll::Ready(result) => result,
        std::task::Poll::Pending => timeout(WAIT, &mut pass).await.unwrap(),
    };
    assert_eq!(result, Ok(None));
    drop(pass);
    drop(runtime);
    let mut runtime = release.open().await;
    runtime.reconcile().await.unwrap();
    let delivery = runtime.rules().history(&w.other, DRYING).await.unwrap()[0]
        .delivery
        .unwrap();
    assert_eq!(delivery.outcome, OutcomeOfDelivery::Uncertain);
    assert_eq!(
        runtime.reconcile_receipts(None).await,
        Ok(unresolved(vec![]))
    );
    prism3d::permissions::change(
        &w.people,
        &w.other_headers,
        w.enabler,
        0,
        prism3d::permissions::Grant::Suspended,
    )
    .await
    .unwrap();
    release
        .site
        .publish(&shelf, conditions::sample(2, Some(65.)))
        .await;
    release.site.complete(53, 2).await;
    w.clock.store(2, Ordering::SeqCst);
    runtime.reconcile().await.unwrap();
    assert_eq!(
        runtime.rules().list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Revoked)
    );
    provider.silent();
}

#[tokio::test]
async fn a_known_provider_rejection_is_not_a_full_ledger_refusal() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut provider = Provider::start().await;
    let destination = release.add(&provider, false).await;
    let w = &release.site.workshop;
    let runtime = release.open().await;
    assert_eq!(
        runtime
            .rules()
            .save(&w.admin, DRYING, None, to(drying(), destination))
            .await,
        Err(Problem::Missing.into())
    );
    assert_eq!(release.request(Some(json!({
        "action":"enable", "id":destination.id.0, "revision":destination.revision.0, "enabled":true
    }))).await.status(), StatusCode::NO_CONTENT);
    let destination = release.selections().await[0];
    let saved = runtime
        .rules()
        .save(&w.admin, DRYING, None, to(drying(), destination))
        .await
        .unwrap();
    release.site.finish_drying().await;
    let (result, ()) = tokio::join!(runtime.reconcile(), async {
        let call = provider.receive().await;
        call.reply
            .send(StatusCode::BAD_REQUEST.into_response())
            .unwrap();
    });
    assert_eq!(result, Ok(None));
    let api = runtime.rules();
    assert_eq!(api.list(&w.other).await, Ok(vec![saved]));
    let runs = api.history(&w.other, DRYING).await.unwrap();
    assert_eq!(runs[0].delivery.unwrap().outcome, OutcomeOfDelivery::Failed);
    let sql = "update notification_ledger set claimed=36864";
    match &w.people.pool {
        prism3d_host::HostPool::Sqlite(db) => drop(sqlx::query(sql).execute(db).await.unwrap()),
        prism3d_host::HostPool::Postgres(db) => drop(sqlx::query(sql).execute(db).await.unwrap()),
    }
    release.site.complete(53, 2).await;
    runtime.reconcile().await.unwrap();
    assert_eq!(
        api.list(&w.other).await.unwrap()[0].problem,
        Some(Problem::JournalFull)
    );
    let runs = api.history(&w.other, DRYING).await.unwrap();
    assert_eq!(runs.len(), 2);
    assert_eq!(runs[1].delivery.unwrap().outcome, OutcomeOfDelivery::Failed);
    provider.silent();
}
