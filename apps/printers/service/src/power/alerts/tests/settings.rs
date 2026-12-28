use super::*;
use crate::database::query_pool;
use sea_query::{Expr, Query};
use std::time::Duration;

#[tokio::test]
async fn losing_the_host_destination_registry_refuses_the_edit_without_changing_policy() {
    let f = Fixture::new().await;
    f.save(Some(f.config(&[1]))).await;
    let original = store::policy(&f.inputs.pool, f.printer)
        .await
        .unwrap()
        .unwrap();
    let (base, identity, server) = f.api().await;
    identity.admin.store(true, Ordering::SeqCst);
    identity.verified_session.store(true, Ordering::SeqCst);
    f.delivery.mode.store(6, Ordering::SeqCst);
    let reply = reqwest::Client::new().put(format!("{base}/{}", f.printer)).json(&json!({
        "revision": original.revision, "configuration": {
            "binding": f.binding, "source_revision": Uuid::from(f.target.revision), "threshold": 260,
            "message": "{printer}: {watts} W", "destinations": [recipient(2)]
        }
    })).send().await.unwrap();
    assert_eq!(reply.status(), 503);
    let current = store::policy(&f.inputs.pool, f.printer)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.revision, original.revision);
    assert_eq!(
        current.destinations[0].destination(),
        recipient(1).destination()
    );
    assert!(f.delivery.sent().is_empty());
    server.abort();
}

#[tokio::test]
async fn missing_binding_is_distinct_from_ambiguous_meter_evidence() {
    let f = Fixture::new().await;
    let id = Uuid::new_v4();
    let add = Query::insert()
        .into_table("printers")
        .columns(["id", "name"])
        .values_panic([Expr::val(id), Expr::val("Printer without a meter")])
        .take();
    query_pool!(&f.inputs.pool, add, query_with, execute).unwrap();
    let (base, identity, server) = f.api().await;
    identity.admin.store(true, Ordering::SeqCst);
    identity.verified_session.store(true, Ordering::SeqCst);
    let client = reqwest::Client::new();
    let response = client
        .get(&base)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let printers: Vec<Value> = response.json().await.unwrap();
    let no_meter = printers.iter().find(|row| row["id"] == json!(id)).unwrap();
    assert!(no_meter["meter"].is_null());
    assert!(no_meter["policy"].is_null());

    f.meter.ambiguous.store(true, Ordering::SeqCst);
    let response = client.get(&base).send().await.unwrap();
    assert_eq!(response.status(), 409);
    assert!(
        response
            .json::<Value>()
            .await
            .unwrap()
            .get("meter")
            .is_none()
    );
    assert_eq!(f.meter.commands.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn revoking_a_session_during_meter_read_withholds_the_admin_snapshot() {
    let f = Fixture::new().await;
    let (base, identity, server) = f.api().await;
    identity.admin.store(true, Ordering::SeqCst);
    identity.verified_session.store(true, Ordering::SeqCst);
    f.meter.wait.store(true, Ordering::SeqCst);
    let read = reqwest::get(&base);
    let revoke = async {
        f.meter.entered.notified().await;
        identity.denied.store(true, Ordering::SeqCst);
        f.meter.resume.notify_one();
    };
    let (response, ()) =
        tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(read, revoke) })
            .await
            .unwrap();
    let response = response.unwrap();
    assert_eq!(response.status(), 403);
    assert!(response.json::<Value>().await.unwrap().is_object());
    assert!(f.delivery.sent().is_empty());
    server.abort();
}
