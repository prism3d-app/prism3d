use super::*;
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use printer_service::{Cameras, Catalog, Equipment, Runtime};
use std::time::Duration;
use tokio::{sync::Notify, time::timeout};
use tower::ServiceExt;

async fn removal(w: &Workshop, admin: &HeaderMap) -> StatusCode {
    let ports = prism3d::printer_ports(
        w.db.pool.clone(),
        w.host.pool.clone(),
        reqwest::Client::new(),
        Arc::new(w.identity.clone()),
    );
    let equipment = Equipment {
        sessions: w.sessions.clone(),
        cameras: Cameras::new(Duration::from_secs(1)),
        filaments: Arc::new(Catalog::default()),
    };
    // Only the in-process routes; never resume sessions or bind a listener.
    let runtime = Runtime::initialize(ports, equipment).await.unwrap();
    let request = Request::delete(format!("/api/printers/{MACHINE}"))
        .header(header::COOKIE, &admin[header::COOKIE])
        .body(Body::empty())
        .unwrap();
    runtime.routes().oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn cancellation_releases_both_fences_after_a_committed_attempt_without_retrying() {
    let mut w = Workshop::new().await;
    let entered = Arc::new(Notify::new());
    w.mail.stalled = Some(entered.clone());
    let owner = w.open().await;
    owner.save(&w.caller, ID, None, RULE).await.unwrap();
    w.job(31, MACHINE, BINDING).await;
    w.event(31, "finished", 1).await;
    let admin = headers(common::admin_cookie(&w.db.host_pool, common::test_provider().id).await);
    let mut sweep = Box::pin(owner.reconcile());
    tokio::select! {
        () = entered.notified() => {}
        result = &mut sweep => panic!("expected a pending send: {result:?}"),
    }
    let mut remove = Box::pin(removal(&w, &admin));
    let mut suspend = Box::pin(permissions::change(
        &w.host,
        &admin,
        w.enabler,
        0,
        permissions::Grant::Suspended,
    ));
    // Prove both writers reached their actual fences, not merely a
    // scheduling or database wait. No other readers can block a preview.
    timeout(Duration::from_secs(10), async {
        tokio::select! {
            code = &mut remove => panic!("removed during send: {code}"),
            result = &mut suspend => panic!("revoked during send: {result:?}"),
            () = async {
                while !w.host.grant_fences.change_pending(w.enabler) {
                    tokio::task::yield_now().await;
                }
                while let Ok(page) = owner.preview(&w.caller, ID).await {
                    assert_eq!(page, []);
                    tokio::task::yield_now().await;
                }
                assert_eq!(owner.preview(&w.caller, ID).await, Err(Problem::Unavailable.into()));
            } => {}
        }
    })
    .await
    .unwrap();
    drop(sweep);
    assert_eq!(remove.await, StatusCode::NO_CONTENT);
    suspend.await.unwrap();
    owner.reconcile().await.unwrap();
    let (other, _) = w.identity.verified_session(&admin).await.unwrap().unwrap();
    let runs = owner.history(&other, ID).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    assert_eq!(w.mail.sent.lock().unwrap().len(), 1);
}
