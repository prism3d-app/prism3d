//! Stop a successful Observations read just before Machines gets its answer.

use std::{
    num::{NonZeroU16, NonZeroU32},
    sync::Arc,
};

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::{
    measurements_v1::{
        BindingScope, HistoryGrant, ReadError, Reading, ResourceOwner, TimeRange, WriteError,
        bind_reader,
    },
    printer_v1::{Graph, Input, PrinterGraphs, Reply},
};
use prism3d_observations::{GraphPolicy, PrinterHistory};
use reqwest::StatusCode;
use serde_json::{Value, json};
use tokio::sync::{Notify, watch};

use super::super::{
    WAIT, Workshop, add,
    archives::{printer, wait},
    common,
};

struct HeldGraph {
    history: Arc<PrinterHistory>,
    sampled: Notify,
    ready: Notify,
    release: Notify,
}

impl PrinterGraphs for HeldGraph {
    fn observe(&self, input: Input) -> Reply<'_, bool, WriteError> {
        Box::pin(async move {
            let changed = self.history.observe(input).await?;
            if changed
                && let Some(Reading::Available { value, .. }) = input.reading
                && value.get() == 51.25
            {
                self.sampled.notify_one();
            }
            Ok(changed)
        })
    }

    fn retire(&self, scope: BindingScope, at: DateTime<Utc>) -> Reply<'_, (), WriteError> {
        self.history.retire(scope, at)
    }

    fn graph<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Reply<'a, Graph, ReadError> {
        Box::pin(async move {
            let graph = self.history.graph(grant, range, budget).await?;
            assert_eq!(graph.slice.summary.unwrap().max.get(), 51.25);
            self.ready.notify_one();
            self.release.notified().await;
            Ok(graph)
        })
    }
}

async fn withheld(expected: StatusCode, change: impl AsyncFnOnce(&common::App, &str)) {
    let w = Workshop::new().await;
    // Reopen the fixture's capture policy with a matching issuer and verifier.
    // Add the printer only on the listener whose sessions use the wrapper.
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let history = w
        .owner
        .printer_history(
            access,
            w.app.state.identity.clone(),
            NonZeroU16::MIN,
            GraphPolicy::default(),
        )
        .await
        .unwrap();
    let held = Arc::new(HeldGraph {
        history,
        sampled: Notify::new(),
        ready: Notify::new(),
        release: Notify::new(),
    });
    let mut options = common::Options::default();
    options.sessions = options.sessions.with_history(issuer, held.clone());
    let app = common::serve_with(&w.db, options).await;
    let (device, report) = watch::channel(("printing", 0.0, 42.0));
    let id = add(&app, &common::serve_fake(printer(report)).await).await;

    // Same registry, without the equipment listener's default Admin cookie.
    let guest = common::serve_fake(app.router()).await;
    let prints = format!("http://{guest}/api/printers/{id}/prints");
    let current = wait(async || {
        let response = reqwest::get(format!("{prints}/current")).await.unwrap();
        match response.status() {
            StatusCode::OK => {
                let print: Value = response.json().await.unwrap();
                print["channels"][0]["id"].is_string().then_some(print)
            }
            StatusCode::NOT_FOUND => None,
            status => panic!("unexpected current print status: {status}"),
        }
    })
    .await;
    let job = current["job_id"].as_str().unwrap();
    let channel = current["channels"][0]["id"].as_str().unwrap();
    let url = format!("{prints}/{job}/graph?capability=temperature&channel={channel}");

    // The opening poll's reading can precede the job's start.
    device.send(("printing", 0.0, 51.25)).unwrap();
    tokio::time::timeout(WAIT, held.sampled.notified())
        .await
        .expect("in-job sample");
    let (response, ()) = tokio::time::timeout(WAIT, async {
        tokio::join!(reqwest::get(url), async {
            held.ready.notified().await;
            change(&app, &id).await;
            held.release.notify_one();
        })
    })
    .await
    .expect("the change can finish while the graph is pending");
    let response = response.unwrap();
    assert_eq!(response.status(), expected);
    assert!(response.bytes().await.unwrap().is_empty());
}

#[tokio::test]
async fn rebinding_the_printer_withholds_the_pending_print_graph() {
    withheld(StatusCode::NOT_FOUND, async |app, id| {
        let card = common::listed_when(app, WAIT, |p| p["model"]["id"].is_string()).await;
        let (_device, report) = watch::channel(("standby", 0.0, 25.0));
        let other = common::serve_fake(printer(report)).await;
        let edited = common::client()
            .post(format!("{}/api/printers/{id}", app.url))
            .json(&json!({"name":"Voron", "model":card["model"]["id"], "address":other}))
            .send()
            .await
            .unwrap();
        assert_eq!(edited.status(), StatusCode::NO_CONTENT);
    })
    .await;
}

#[tokio::test]
async fn requiring_sign_in_withholds_the_guests_pending_print_graph() {
    withheld(StatusCode::UNAUTHORIZED, async |app, _| {
        sqlx::query("update sign_in_policy set required=true")
            .execute(app.host_postgres())
            .await
            .unwrap();
    })
    .await;
}
