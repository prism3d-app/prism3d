//! Rotate the saved configuration after sampling and before the route's
//! final authorization. No delay, extra permission or second provider.

use super::*;
use prism3d_contracts::host::{
    devices_v1::{Catalog, DeviceHost, DeviceSession, Operation, bind_device_host},
    identity_v1::Action,
};
use std::sync::atomic::AtomicUsize;

struct RotateBeforeDisclosure {
    host: Arc<LocalHomeAssistant>,
    pool: sqlx::PgPool,
    views: AtomicUsize,
}

impl DeviceHost for RotateBeforeDisclosure {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        self.host.discover()
    }

    fn begin<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, DeviceSession> {
        Box::pin(async move {
            assert_eq!(action, Action::ViewWorkshop);
            if self.views.fetch_add(1, Ordering::SeqCst) == 1 {
                let changed = sqlx::query(
                    "update home_assistant_connection set revision=$1, access_token='rotated'",
                )
                .bind(Uuid::from_u128(99))
                .execute(&self.pool)
                .await
                .unwrap();
                assert_eq!(changed.rows_affected(), 1);
            }
            self.host.begin(caller, action).await
        })
    }
}

#[tokio::test]
async fn fleet_withholds_a_meter_sample_when_credentials_change_during_assembly() {
    let w = Workshop::new(Capability::Power).await;
    let row = w.bind(Capability::Power).await;
    let live = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(live.freshness, Freshness::Fresh);
    let host = Arc::new(RotateBeforeDisclosure {
        host: w.adapter.clone(),
        pool: w.db.host_pool.clone(),
        views: AtomicUsize::new(0),
    });
    let devices = PowerDevices::new(w.db.pool.clone(), |bindings| {
        bind_device_host(ResourceOwner::Machines, host.clone(), bindings)
    });
    let routes = w.runtime.clone().with_power_devices(devices).routes();
    let url = format!(
        "http://{}{}",
        common::serve_fake(routes).await,
        crate::READINGS
    );
    let cookie = common::admin_cookie(&w.db.host_pool, common::test_provider().id).await;
    let client = common::client();
    let read = || client.get(&url).header(COOKIE, &cookie).send();
    let refused = read().await.unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::CONFLICT);
    let body = refused.json::<serde_json::Value>().await.unwrap();
    assert_eq!(body["code"], "home_assistant_source_changed");
    assert!(body.get("readings").is_none());

    w.peer.change(|core| {
        core.token = "rotated";
        core.states[0]["state"] = json!("0.017");
    });
    w.second.store(120, Ordering::SeqCst);
    w.report(conformance::at(120)).await;
    let body = read()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(
        body["readings"][0]["power"],
        json!({"state":"17","unit":"W"})
    );
    assert!(w.sent().is_empty());
}
