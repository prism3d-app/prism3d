//! Exercise the real Host and recorder with an independent owner directory.

use std::sync::Arc;

use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity},
    observations::capture_v1::{
        Decision,
        display::{Directory, Labels},
    },
};
use prism3d_host::capture::{Offer, local_routes, with_display};
use prism3d_observations::capture::administration;

use super::*;

struct Meters {
    identity: Arc<dyn Identity>,
    dryer: BindingScope,
}

impl Directory for Meters {
    fn names<'a>(&'a self, caller: &'a Caller) -> Decision<'a, Vec<Labels>> {
        Box::pin(async move {
            self.identity.authorize(caller, Action::Administer).await?;
            let mut previous = self.dryer;
            previous.series.generation = id(70);
            Ok(vec![
                Labels {
                    scope: previous,
                    device: Some("Retired meter".into()),
                    reading: None,
                    target: None,
                    rules: Default::default(),
                },
                Labels {
                    scope: self.dryer,
                    device: Some(" Bench meter ".into()),
                    reading: Some("Power in watts".into()),
                    target: Some("Sunlu dryer".into()),
                    rules: [(id(11), "High power".into()), (id(80), "Unrelated".into())].into(),
                },
            ])
        })
    }
}

async fn named(w: &Workshop, offer: Offer) -> (Api, Arc<Mutex<Recorder>>) {
    w.owner.activate(id(3), None, id(4)).await.unwrap();
    let identity = w.app.state.identity.clone();
    let recorder = w
        .owner
        .recorder(identity.clone(), NonZeroU16::MIN)
        .await
        .unwrap();
    let recorder = Arc::new(Mutex::new(recorder));
    let (dryer, _) = bind_meter(&recorder, 10).await;
    let routes = local_routes(
        identity.clone(),
        Some(administration(recorder.clone())),
        offer,
    );
    let mut directories: Vec<Arc<dyn Directory>> = vec![Arc::new(Meters {
        identity: identity.clone(),
        dryer,
    })];
    if offer != Offer::Filament {
        directories.push(printer_service::capture_names(w.db.pool.clone(), identity));
    }
    (w.serve(with_display(routes, directories)).await, recorder)
}

fn expected() -> Value {
    json!([{
        "series":meter(), "device":"Bench meter", "reading":"Power in watts",
        "bindings":[{"binding":bindings(10)[1], "name":"Sunlu dryer",
            "rules":[{"rule":id::<Uuid>(11), "name":"High power"}]}]
    }])
}

#[tokio::test]
async fn only_current_registered_dependencies_are_named_and_never_editable() {
    let w = Workshop::new().await;
    let (api, recorder) = named(&w, Offer::Workshop).await;
    let view = api.read().await;
    assert_eq!(view["display"], expected());
    let mut edit = view["edit"].clone();
    assert_eq!(edit.get("display"), None);
    edit["workshop"] = json!([{"phase":"idle","purpose":"detector","sampling":"full"}]);
    let preview = ok(api.preview(&edit).await).await;
    assert_eq!(preview["display"], expected());
    assert_eq!(
        preview["impacts"][0]["changes"][0]["rules"][0]["rule"],
        json!(id::<Uuid>(11))
    );
    let mut forged = edit.clone();
    forged["display"] = expected();
    for response in [api.preview(&forged).await, api.put(&forged).await] {
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            "invalid_capture_settings"
        );
    }
    // Same device, channel, place and rule; old captions must not follow a new binding.
    bind_meter(&recorder, 20).await;
    conflict(api.put(&edit).await).await;
    let rebound = api.read().await;
    assert_eq!(rebound["channels"][0]["bindings"], bindings(20));
    assert_eq!(rebound.get("display"), None);
    assert_eq!(
        ok(api.preview(&rebound["edit"]).await).await.get("display"),
        None
    );
}

#[tokio::test]
async fn demotion_withholds_device_place_and_rule_names_until_readmitted() {
    let w = Workshop::new().await;
    let (mut api, _recorder) = named(&w, Offer::Filament).await;
    let view = api.read().await;
    assert_eq!(view["display"], expected());
    sqlx::query("update profiles set workshop_role='member' where workshop_role='admin'")
        .execute(&w.db.host_pool)
        .await
        .unwrap();
    for denied in [api.get().await, api.preview(&view["edit"]).await] {
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        assert_eq!(denied.headers()["cache-control"], "private, no-store");
        assert!(denied.bytes().await.unwrap().is_empty());
    }
    api.cookie = w.admin().await;
    assert_eq!(api.read().await["display"], expected());
}

#[tokio::test]
async fn a_shared_meter_does_not_disclose_filament_names_on_the_printers_offer() {
    let w = Workshop::new().await;
    let (api, _recorder) = named(&w, Offer::Printers).await;
    let view = api.read().await;
    assert_eq!(view["channels"][0]["bindings"], json!([bindings(10)[0]]));
    assert_eq!(view.get("display"), None);
    assert_eq!(
        ok(api.preview(&view["edit"]).await).await.get("display"),
        None
    );
}

#[tokio::test]
async fn a_failed_directory_lookup_withholds_the_whole_answer_until_recovery() {
    let w = Workshop::new().await;
    let (api, _recorder) = named(&w, Offer::Workshop).await;
    let view = api.read().await;
    assert_eq!(view["display"], expected());
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query("alter table printer_history_bindings rename to offline"),
        execute
    )
    .unwrap();
    for response in [api.get().await, api.preview(&view["edit"]).await] {
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({"code":"capture_unavailable"})
        );
    }
    crate::machines_sql!(
        &w.db.pool,
        sqlx::query("alter table offline rename to printer_history_bindings"),
        execute
    )
    .unwrap();
    assert_eq!(api.read().await["display"], expected());
}
