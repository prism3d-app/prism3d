use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use prism3d_contracts::host::notification_attachments_v1::Photo;
use prism3d_contracts::host::notifications_v1::{
    Access, ActionId, Caller, Content, Error, Notifications, Operation, Receipt, bind,
};
use sea_query::{Expr, ExprTrait, Query};
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio::time::timeout;

use super::*;
use crate::Equipment;
use crate::database::{Pool, query_pool};
use crate::printers::{jobs::Jobs, status::PrinterStatus};
use crate::startup_tests::{IdentityFixture, listener, test_runtime};
use crate::test_database::Database;

mod events;
mod photos;
mod plate;
mod session;

fn target(id: u128) -> Destination {
    Destination {
        id: Uuid::from_u128(id).into(),
        revision: Uuid::from_u128(id + 10).into(),
    }
}

fn selection(id: u128) -> Selection {
    Selection {
        id: Uuid::from_u128(id),
        revision: Uuid::from_u128(id + 10),
    }
}

type Delivery = (ActionId, Destination, String);

#[derive(Default)]
struct Provider {
    sent: Mutex<Vec<Delivery>>,
    attached: Mutex<Vec<(ActionId, Destination, Vec<u8>)>>,
    offline: AtomicBool,
    lost: AtomicBool,
    checking: Notify,
    arrived: Notify,
    release: Notify,
}

struct Port {
    access: Access,
    provider: Arc<Provider>,
}

fn registration(provider: &Arc<Provider>) -> Sender {
    let (grant, access) = bind(Caller::Machines);
    Sender {
        host: Box::new(Port {
            access,
            provider: provider.clone(),
        }),
        grant,
    }
}

impl Notifications for Port {
    fn destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>> {
        Box::pin(async move {
            assert_eq!(self.access.authorize(grant)?, Caller::Machines);
            if self.provider.offline.load(Ordering::SeqCst) {
                return Err(Error::Unavailable);
            }
            Ok(vec![target(1), target(2), target(3)])
        })
    }

    fn deliver<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        content: Content<'a>,
    ) -> Operation<'a, Receipt> {
        Box::pin(async move {
            assert_eq!(self.access.authorize(grant)?, Caller::Machines);
            let Content::Printer(text) = content else {
                panic!("wrong caller content")
            };
            let provider = &self.provider;
            provider
                .sent
                .lock()
                .unwrap()
                .push((action, destination, text.to_owned()));
            provider.arrived.notify_one();
            if provider.lost.load(Ordering::SeqCst) {
                return Err(Error::Unavailable);
            }
            if destination == target(2) {
                return Ok(Receipt::Failed);
            }
            if destination == target(3) {
                return Err(Error::Changed);
            }
            if destination == target(4) {
                provider.release.notified().await;
            }
            Ok(Receipt::Delivered)
        })
    }

    fn receipt<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'a, Option<Receipt>> {
        Box::pin(async move {
            assert_eq!(self.access.authorize(grant)?, Caller::Machines);
            if self.provider.offline.load(Ordering::SeqCst) {
                return Err(Error::Unavailable);
            }
            if destination == target(5) {
                self.provider.checking.notify_one();
                self.provider.release.notified().await;
            }
            let sent = self.provider.sent.lock().unwrap();
            let found = sent
                .iter()
                .any(|(id, target, _)| (*id, *target) == (action, destination));
            Ok(found.then_some(Receipt::Uncertain))
        })
    }
}

impl Attachments for Port {
    fn photo_destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>> {
        Box::pin(async move {
            assert_eq!(self.access.authorize(grant)?, Caller::Machines);
            Ok(vec![target(1)])
        })
    }

    fn deliver_with_photo<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        text: &'a str,
        photo: Photo<'a>,
    ) -> Operation<'a, Receipt> {
        Box::pin(async move {
            assert_eq!(destination, target(1));
            self.provider.attached.lock().unwrap().push((
                action,
                destination,
                photo.bounded_jpeg().unwrap().to_vec(),
            ));
            self.deliver(grant, action, destination, Content::Printer(text))
                .await
        })
    }
}

async fn printer(pool: &Pool) -> Jobs {
    let id = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("printers")
        .columns(["id", "name"])
        .values_panic([Expr::val(id), Expr::val("Bench")])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
    Jobs::new(id)
}

fn report(native: &str, state: &str) -> PrinterStatus {
    PrinterStatus {
        state: "connected".into(),
        job_state: Some(state.to_owned()),
        job_id: Some(native.to_owned()),
        job_name: Some("/private/job.3mf".into()),
        ..PrinterStatus::unavailable()
    }
}

async fn select(pool: &Pool, targets: &[u128]) {
    let mut policy = store::read(pool).await.unwrap();
    policy.destinations = targets.iter().map(|id| selection(*id)).collect();
    policy.started = Some("S/{printer}".into());
    policy.failed = Some("F/{printer}".into());
    policy.finished = Some("C/{printer}".into());
    let mut tx = pool.begin().await.unwrap();
    store::save(&mut tx, policy).await.unwrap().unwrap();
    tx.commit().await.unwrap();
}

async fn event(pool: &Pool, kind: &str) -> ActionId {
    let query = Query::select()
        .column("id")
        .from("job_events")
        .and_where(Expr::col("kind").eq(kind))
        .take();
    let id: Uuid = query_pool!(pool, query, query_scalar_with, fetch_one).unwrap();
    id.into()
}

#[tokio::test]
async fn observation_delivers_only_selected_transitions_once_without_leaking_the_filename() {
    let db = Database::new().await;
    let pool = &db.pool;
    let mut jobs = printer(pool).await;
    let provider = Arc::default();
    let sender = registration(&provider);
    select(pool, &[1, 2, 3]).await;
    for state in ["printing", "paused", "printing", "error", "error"] {
        jobs.observe(pool, &report("001", state)).await.unwrap();
    }
    for (kind, text) in [("started", "S/Bench"), ("failed", "F/Bench")] {
        let id = event(pool, kind).await;
        assert!(worker::drain_one(pool, &sender).await.unwrap());
        let mut sent = std::mem::take(&mut *provider.sent.lock().unwrap());
        sent.sort_by_key(|(_, d, _)| Uuid::from(d.id));
        assert_eq!(sent, [1, 2, 3].map(|n| (id, target(n), text.to_owned())));
    }
    assert!(!worker::drain_one(pool, &sender).await.unwrap());
    select(pool, &[1]).await;
    for state in ["printing", "complete"] {
        jobs.observe(pool, &report("002", state)).await.unwrap();
    }
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    assert!(worker::drain_one(pool, &sender).await.unwrap());
    let finished = event(pool, "finished").await;
    let sent = provider.sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1], (finished, target(1), "C/Bench".into()));
    assert_ne!(sent[0].0, finished);
}

#[tokio::test]
async fn disabled_and_superseded_selections_do_not_backfill_even_if_a_worker_read_the_row() {
    let db = Database::new().await;
    let pool = &db.pool;
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    select(pool, &[1]).await;
    jobs.observe(pool, &report("001", "cancelled"))
        .await
        .unwrap();
    assert!(store::next(pool).await.unwrap().is_empty());
    jobs.observe(pool, &report("002", "printing"))
        .await
        .unwrap();
    let old = store::next(pool).await.unwrap().pop().unwrap();
    select(pool, &[2]).await;
    assert!(!old.claim(pool).await.unwrap());
    assert!(store::next(pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn host_outage_before_claim_recovers_but_lost_replies_reconcile_without_resending() {
    let db = Database::new().await;
    let pool = &db.pool;
    let provider = Arc::new(Provider::default());
    provider.offline.store(true, Ordering::SeqCst);
    select(pool, &[1]).await;
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    let run = || async {
        worker::drain_one(pool, &registration(&provider))
            .await
            .unwrap()
    };
    assert!(!run().await);
    assert!(!store::next(pool).await.unwrap()[0].claimed);
    provider.offline.store(false, Ordering::SeqCst);
    provider.lost.store(true, Ordering::SeqCst);
    assert!(!run().await);
    assert!(store::next(pool).await.unwrap()[0].claimed);
    provider.lost.store(false, Ordering::SeqCst);
    assert!(run().await);
    assert!(store::next(pool).await.unwrap().is_empty());
    let started = event(pool, "started").await;
    assert_eq!(
        *provider.sent.lock().unwrap(),
        [(started, target(1), "S/Bench".into())]
    );
}

#[tokio::test]
async fn an_interrupted_claim_does_not_regain_authority_from_a_missing_receipt() {
    let db = Database::new().await;
    let pool = &db.pool;
    select(pool, &[1]).await;
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    let pending = store::next(pool).await.unwrap();
    assert!(pending[0].claim(pool).await.unwrap());
    assert!(!pending[0].claim(pool).await.unwrap());
    let provider = Arc::default();
    assert!(
        worker::drain_one(pool, &registration(&provider))
            .await
            .unwrap()
    );
    assert!(provider.sent.lock().unwrap().is_empty());
    assert!(store::next(pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn withdrawing_permission_while_host_checks_receipts_cancels_dispatch() {
    let db = Database::new().await;
    let pool = &db.pool;
    select(pool, &[5]).await;
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    let provider = Arc::new(Provider::default());
    let sender = registration(&provider);
    let mut checking = std::pin::pin!(worker::drain_one(pool, &sender));
    tokio::select! {
        () = provider.checking.notified() => {}
        result = &mut checking => panic!("unexpected dispatch: {result:?}"),
    }
    select(pool, &[]).await;
    provider.release.notify_one();
    assert!(checking.await.unwrap());
    assert!(provider.sent.lock().unwrap().is_empty());
    assert!(store::next(pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_delayed_provider_never_holds_the_writer_needed_to_close_a_job() {
    let db = Database::new().await;
    let pool = &db.pool;
    select(pool, &[4]).await;
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    let provider = Arc::default();
    let sender = registration(&provider);
    let mut active = std::pin::pin!(worker::drain_one(pool, &sender));
    tokio::select! {
        () = provider.arrived.notified() => {}
        result = &mut active => panic!("attempt returned early: {result:?}"),
    }
    timeout(
        Duration::from_secs(2),
        jobs.observe(pool, &report("001", "complete")),
    )
    .await
    .unwrap()
    .unwrap();
    provider.release.notify_one();
    assert!(active.await.unwrap());
    let finished = event(pool, "finished").await;
    assert_eq!(
        store::next(pool).await.unwrap()[0].event_id,
        Uuid::from(finished)
    );
}

async fn runtime(db: &Database, provider: &Arc<Provider>) -> (Runtime, Arc<IdentityFixture>) {
    let directory = tempfile::tempdir().unwrap();
    let equipment = Equipment::configured(directory.path(), "off").unwrap();
    let identity = Arc::new(IdentityFixture::default());
    let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
    let Sender { host, grant } = registration(provider);
    (runtime.with_job_alerts(host, grant), identity)
}

#[tokio::test]
async fn only_admins_can_choose_current_enabled_destinations_and_replace_the_latest_revision() {
    let db = Database::new().await;
    let provider = Arc::default();
    let (runtime, identity) = runtime(&db, &provider).await;
    let (base, server) = listener(runtime.routes()).await;
    let url = format!("{base}/api/printers/job-alerts");
    let client = reqwest::Client::new();
    let put = |body: &Value| client.put(&url).json(body).send();
    assert_eq!(client.get(&url).send().await.unwrap().status(), 403);
    assert_eq!(put(&json!({})).await.unwrap().status(), 403);
    identity.admin.store(true, Ordering::SeqCst);
    let reply = client.get(&url).send().await.unwrap();
    assert_eq!(reply.headers()["cache-control"], "private, no-store");
    let mut edit: Value = reply.json().await.unwrap();
    assert_eq!(
        edit.as_object_mut().unwrap().remove("photo_destinations"),
        Some(json!([selection(1)]))
    );
    assert_eq!(edit["destinations"], json!([]));
    edit["started"] = json!("S/{printer}");
    edit["destinations"] = json!([selection(1)]);
    edit["destinations"][0]["revision"] = json!(Uuid::nil());
    let reply = put(&edit).await.unwrap();
    assert_eq!(reply.status(), 409);
    assert_eq!(
        reply.json::<Value>().await.unwrap()["code"],
        "notification_destination_changed"
    );
    edit["destinations"] = json!([selection(1)]);
    provider.offline.store(true, Ordering::SeqCst);
    assert_eq!(put(&edit).await.unwrap().status(), 503);
    provider.offline.store(false, Ordering::SeqCst);
    let mut saved: Value = put(&edit).await.unwrap().json().await.unwrap();
    saved.as_object_mut().unwrap().remove("photo_destinations");
    assert_ne!(edit["revision"], saved["revision"]);
    let reply = put(&edit).await.unwrap();
    assert_eq!(reply.status(), 409);
    assert_eq!(
        reply.json::<Value>().await.unwrap()["code"],
        "job_alerts_changed"
    );
    edit["revision"] = saved["revision"].clone();
    assert_eq!(saved, edit);
    provider.offline.store(true, Ordering::SeqCst);
    edit["destinations"] = json!([]);
    assert_eq!(put(&edit).await.unwrap().status(), 200);
    assert!(store::read(&db.pool).await.unwrap().destinations.is_empty());
    server.abort();
}

#[tokio::test]
async fn invalid_templates_and_destination_lists_cannot_change_saved_settings() {
    let db = Database::new().await;
    let (runtime, identity) = runtime(&db, &Arc::default()).await;
    let (base, server) = listener(runtime.routes()).await;
    let url = format!("{base}/api/printers/job-alerts");
    let client = reqwest::Client::new();
    let put = |body: &Value| client.put(&url).json(body).send();
    identity.admin.store(true, Ordering::SeqCst);
    let saved = serde_json::to_value(store::read(&db.pool).await.unwrap()).unwrap();
    let mut edit = saved.clone();
    edit["destinations"] = json!([selection(1)]);
    for bad in [
        "",
        " ",
        "{file}",
        "{printer}{printer}",
        "a\nb",
        &"ä".repeat(257),
    ] {
        edit["started"] = json!(bad);
        let reply = put(&edit).await.unwrap();
        assert_eq!(reply.status(), 422);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["code"],
            "invalid_job_alerts"
        );
    }
    edit["started"] = json!("S/{printer}");
    edit["destinations"] = json!([selection(1), selection(1)]);
    assert_eq!(put(&edit).await.unwrap().status(), 422);
    edit["destinations"] = json!((1..=17).map(selection).collect::<Vec<_>>());
    assert_eq!(put(&edit).await.unwrap().status(), 422);
    edit["token"] = json!("not-accepted");
    assert_eq!(put(&edit).await.unwrap().status(), 400);
    let mut reloaded = client
        .get(&url)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    reloaded
        .as_object_mut()
        .unwrap()
        .remove("photo_destinations");
    assert_eq!(reloaded, saved);
    server.abort();
}

#[tokio::test]
async fn photo_consent_is_exact_and_can_be_removed_without_turning_off_text() {
    let db = Database::new().await;
    let provider = Arc::default();
    let (runtime, identity) = runtime(&db, &provider).await;
    let (base, server) = listener(runtime.routes()).await;
    let url = format!("{base}/api/printers/job-alerts");
    let client = reqwest::Client::new();
    identity.admin.store(true, Ordering::SeqCst);
    let mut edit = serde_json::to_value(store::read(&db.pool).await.unwrap()).unwrap();
    edit["destinations"] = json!([selection(1), selection(2)]);
    edit["started"] = json!("S/{printer}");
    edit["photos"] = json!([selection(2)]);
    let rejected = client.put(&url).json(&edit).send().await.unwrap();
    assert_eq!(rejected.status(), 409);
    assert_eq!(
        rejected.json::<Value>().await.unwrap()["code"],
        "notification_photo_destination_changed"
    );
    edit["photos"] = json!([selection(1)]);
    let enabled = client.put(&url).json(&edit).send().await.unwrap();
    assert_eq!(enabled.status(), 200);
    let enabled: Value = enabled.json().await.unwrap();
    assert_eq!(enabled["photos"], json!([selection(1)]));
    edit["revision"] = enabled["revision"].clone();
    edit["photos"] = json!([]);
    identity.admin.store(false, Ordering::SeqCst);
    assert_eq!(
        client.put(&url).json(&edit).send().await.unwrap().status(),
        403
    );
    identity.admin.store(true, Ordering::SeqCst);
    assert_eq!(
        client.put(&url).json(&edit).send().await.unwrap().status(),
        200
    );
    let reloaded: Value = client.get(&url).send().await.unwrap().json().await.unwrap();
    assert_eq!(reloaded["photos"], json!([]));
    assert_eq!(reloaded["destinations"], edit["destinations"]);
    assert_eq!(reloaded["started"], edit["started"]);
    assert!(provider.attached.lock().unwrap().is_empty());
    assert!(provider.sent.lock().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
async fn restart_drains_an_enabled_start_but_not_the_unselected_end() {
    let db = Database::new().await;
    let pool = &db.pool;
    let mut policy = store::read(pool).await.unwrap();
    policy.started = Some("{printer}".into());
    policy.destinations = vec![selection(1)];
    let mut tx = pool.begin().await.unwrap();
    store::save(&mut tx, policy).await.unwrap().unwrap();
    tx.commit().await.unwrap();
    let mut jobs = printer(pool).await;
    jobs.observe(pool, &report("001", "printing"))
        .await
        .unwrap();
    jobs.observe(pool, &report("001", "complete"))
        .await
        .unwrap();
    let start = event(pool, "started").await;
    assert_ne!(event(pool, "finished").await, start);
    // Inspect the full queue before the worker can retire either event.
    let query = Query::select()
        .column("event_id")
        .from("job_alert_outbox")
        .take();
    let queued: Vec<Uuid> = query_pool!(pool, query, query_scalar_with, fetch_all).unwrap();
    assert_eq!(queued, [Uuid::from(start)]);
    let provider = Arc::default();
    let (_runtime, _) = runtime(&db, &provider).await;
    timeout(Duration::from_secs(5), provider.arrived.notified())
        .await
        .unwrap();
    assert_eq!(
        *provider.sent.lock().unwrap(),
        [(start, target(1), "Bench".into())]
    );
}

#[test]
fn the_printer_label_is_bounded_and_never_interpreted_as_a_template() {
    assert_eq!(render("A{printer}", "\n{file}\0"), "A{file}");
    assert_eq!(render("{printer}", &"🖨".repeat(4000)), "🖨".repeat(128));
    assert_eq!(render("{printer}", "\r"), "Printer");
}
