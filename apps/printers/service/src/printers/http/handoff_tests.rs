//! Stall the history port at its commit boundary while a real session keeps
//! polling and dispatching controls to a loopback printer.

use std::{
    num::NonZeroU32,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use chrono::{DateTime, Utc};
use prism3d_contracts::machines::dispatch_v1::MachineBinding;
use prism3d_contracts::observations::{
    measurements_v1::{
        BindingScope, HistoryGrant, ReadError, Reading, ResourceOwner, TimeRange, WriteError,
        bind_reader,
    },
    printer_v1::{Graph, Input, PollDelivery, PollReceipt, PrinterGraphs, Reply},
};
use serde_json::json;
use tokio::{
    sync::{broadcast, mpsc, oneshot, watch},
    time::timeout,
};

use super::*;
use crate::{
    Cameras, Equipment, Sessions,
    printers::Control,
    startup_tests::{IdentityFixture, listener, test_runtime},
    test_database::Database,
};

const WAIT: Duration = Duration::from_secs(10);

struct Pending {
    input: Input,
    commit: oneshot::Sender<bool>,
}

impl Pending {
    fn visible(self) {
        self.commit.send(true).unwrap();
    }
}

struct Stalled(mpsc::Sender<Pending>);

impl PrinterGraphs for Stalled {
    fn observe(&self, input: Input) -> Reply<'_, bool, WriteError> {
        Box::pin(async move {
            let (commit, wait) = oneshot::channel();
            self.0.send(Pending { input, commit }).await.unwrap();
            wait.await.map_err(|_closed| WriteError::Unavailable)
        })
    }

    fn retire(&self, _: BindingScope, _: DateTime<Utc>) -> Reply<'_, (), WriteError> {
        Box::pin(async { Ok(()) })
    }

    fn graph<'a>(
        &'a self,
        _: &'a HistoryGrant,
        _: TimeRange,
        _: NonZeroU32,
    ) -> Reply<'a, Graph, ReadError> {
        panic!("history reads are not part of live recording")
    }
}

fn printer() -> Router {
    let controls = Arc::new(AtomicU32::default());
    let reports = controls.clone();
    Router::new()
        .route(
            "/printer/objects/list",
            get(|| async { Json(json!({"result":{"objects":["heater_bed"]}})) }),
        )
        .route(
            "/printer/objects/query",
            get(async move || {
                let n = reports.load(Ordering::SeqCst);
                let state = if n.is_multiple_of(2) {
                    "printing"
                } else {
                    "paused"
                };
                Json(json!({"result":{"status":{
                    "print_stats":{"state":state,"filename":"sample.gcode"},
                    "heater_bed":{"temperature":40+n}
                }}}))
            }),
        )
        .route(
            "/printer/print/pause",
            post(async move || {
                controls.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }),
        )
}

struct Fixture {
    state: AppState,
    connection: store::Connection,
    port: Arc<Stalled>,
    identity: Arc<IdentityFixture>,
    inputs: mpsc::Receiver<Pending>,
    samples: broadcast::Receiver<(Uuid, Uuid)>,
    materials: watch::Receiver<()>,
    peer: tokio::task::JoinHandle<()>,
    _db: Database,
}

impl Fixture {
    async fn new() -> Self {
        let db = Database::new().await;
        let (address, peer) = listener(printer()).await;
        let connection = NewPrinter {
            name: "Fixture",
            location: None,
            camera_rotation: None,
            target: Target {
                address: &address,
                username: None,
                secret: None,
                serial: None,
            },
            model: models::resolve(None),
        }
        .insert((&db.pool).into(), None, None)
        .await
        .unwrap();
        let (port, inputs) = mpsc::channel(1);
        let port = Arc::new(Stalled(port));
        let sessions = Sessions::new(Duration::from_secs(3600))
            .with_history(bind_reader(ResourceOwner::Machines).0, port.clone());
        let samples = sessions.history().observed().unwrap().subscribe();
        let mut materials = sessions.material_wakes();
        let identity = Arc::new(IdentityFixture::default());
        identity.admin.store(true, Ordering::SeqCst);
        let equipment = Equipment {
            sessions,
            cameras: Cameras::new(WAIT),
            filaments: Arc::default(),
        };
        let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
        runtime.resume().await.unwrap();
        timeout(WAIT, materials.changed()).await.unwrap().unwrap();
        Self {
            state: runtime.0,
            connection,
            port,
            identity,
            inputs,
            samples,
            materials,
            peer,
            _db: db,
        }
    }

    async fn next(&mut self, revision: Uuid, expected: f64) -> Pending {
        let pending = timeout(WAIT, self.inputs.recv()).await.unwrap().unwrap();
        assert_eq!(pending.input.scope.revision, revision.into());
        let Some(Reading::Available { value, .. }) = pending.input.reading else {
            panic!("missing bed reading");
        };
        assert_eq!(value.get(), expected);
        pending
    }

    fn target(&self) -> MachineBinding {
        MachineBinding {
            machine: self.connection.id.into(),
            revision: self.connection.revision.into(),
        }
    }

    async fn delivered(&self, from: DateTime<Utc>) -> Result<PollReceipt, WriteError> {
        timeout(
            WAIT,
            self.state
                .sessions
                .settle(self.target(), self.port.clone(), from),
        )
        .await
        .expect("delivery never settled")
    }

    async fn control(&mut self) {
        let send = self.state.sessions.send(
            self.connection.id,
            Control::Pause,
            false,
            self.identity.caller(),
        );
        timeout(WAIT, send).await.expect("control stalled").unwrap();
        timeout(WAIT, self.materials.changed())
            .await
            .expect("live recording stalled")
            .unwrap();
    }

    // The material wake precedes the job write. Wait for that critical
    // section to finish before asserting who owns the fleet lock.
    async fn recorded(&self) {
        let gate = self.state.sessions.configuration();
        drop(timeout(WAIT, gate.lock()).await.unwrap());
    }

    async fn stop(&mut self) {
        let sessions = &self.state.sessions;
        sessions.stop(self.connection.id);
        timeout(WAIT, sessions.join_history_workers())
            .await
            .unwrap();
        assert!(
            self.inputs.is_empty(),
            "retired worker submitted a queued poll"
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.state.sessions.stop(self.connection.id);
        self.peer.abort();
    }
}

#[tokio::test]
async fn a_full_history_queue_never_blocks_controls_or_live_recording_and_recovers_in_order() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    for _ in 0..10 {
        f.control().await;
    }
    let card = store::printer(&f.state.pool, id).await.unwrap().unwrap();
    assert!(card.job_started_at.is_some());
    assert_eq!(card.bed_temp, Some(50.0));
    assert!(f.inputs.is_empty());
    assert!(f.samples.is_empty(), "sample notice preceded commit");
    let from = first.input.at;
    first.visible();
    assert_eq!(
        timeout(WAIT, f.samples.recv()).await.unwrap().unwrap(),
        (id, revision)
    );
    // The first eight pending polls survive, not the two overflowing ones.
    for n in 41..=48 {
        f.next(revision, f64::from(n)).await.visible();
    }
    f.control().await;
    f.next(revision, 51.0).await.visible();
    assert_eq!(f.delivered(from).await, Err(WriteError::Conflict));
    f.stop().await;
}

#[tokio::test]
async fn settlement_waits_for_the_whole_queue_without_taking_a_poll_slot_or_the_fleet_lock() {
    let mut f = Fixture::new().await;
    let revision = f.connection.revision;
    let first = f.next(revision, 40.0).await;
    for _ in 0..8 {
        f.control().await;
    }
    f.recorded().await;
    let sessions = f.state.sessions.clone();
    let from = first.input.at;
    let mut delivery = sessions.settle(f.target(), f.port.clone(), from);
    assert!(futures::poll!(&mut delivery).is_pending());
    assert!(sessions.configuration().try_lock().is_ok());
    first.visible();
    for n in 41..=48 {
        let commit = f.next(revision, f64::from(n)).await;
        assert!(futures::poll!(&mut delivery).is_pending());
        commit.visible();
    }
    let receipt = timeout(WAIT, delivery).await.unwrap().unwrap();
    assert_eq!(receipt.delivered, 9);
    assert_eq!(f.delivered(from).await, Ok(receipt));
    f.stop().await;
    assert_eq!(
        f.delivered(DateTime::UNIX_EPOCH).await,
        Err(WriteError::StaleSource)
    );
}

#[tokio::test]
async fn a_poll_queued_during_the_binding_check_requires_a_fresh_receipt() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    let from = first.input.at;
    first.visible();
    let before = f.delivered(from).await.unwrap();
    let sessions = f.state.sessions.clone();
    let guard = sessions.history_fence(id).await;
    let mut checking = sessions.settle(f.target(), f.port.clone(), from);
    assert!(futures::poll!(&mut checking).is_pending());
    f.control().await;
    drop(guard);
    assert_eq!(
        timeout(WAIT, checking).await.unwrap(),
        Err(WriteError::Conflict)
    );
    f.next(revision, 41.0).await.visible();
    assert_eq!(
        f.delivered(from).await,
        Ok(PollReceipt {
            delivered: 2,
            ..before
        })
    );
    f.stop().await;
}

#[tokio::test]
async fn a_refused_channel_taints_the_attempt_but_not_a_later_window() {
    let mut f = Fixture::new().await;
    let revision = f.connection.revision;
    let failed = timeout(WAIT, f.inputs.recv()).await.unwrap().unwrap();
    let at = failed.input.at;
    drop(failed.commit);
    f.control().await;
    f.next(revision, 41.0).await.visible();
    assert_eq!(f.delivered(at).await, Err(WriteError::Conflict));
    assert_eq!(
        f.delivered(at + chrono::TimeDelta::nanoseconds(1))
            .await
            .unwrap()
            .delivered,
        2
    );
    f.stop().await;
}

#[tokio::test]
async fn a_resumed_writer_cannot_vouch_for_a_prefix_that_reaches_a_previous_loss() {
    let mut f = Fixture::new().await;
    let revision = f.connection.revision;
    let lost = f.next(revision, 40.0).await;
    let from = lost.input.at;
    drop(lost.commit);
    f.stop().await;
    f.state.sessions.watch(
        reqwest::Client::new(),
        f.state.pool.clone(),
        f.connection.clone(),
        None,
    );
    let resumed = f.next(revision, 40.0).await;
    let current = resumed.input.at;
    resumed.commit.send(false).unwrap();
    assert_eq!(f.delivered(from).await, Err(WriteError::Conflict));
    assert_eq!(f.delivered(current).await.unwrap().delivered, 1);
    f.stop().await;
}

#[tokio::test]
async fn a_settlement_deadline_does_not_cancel_the_admitted_poll() {
    let mut f = Fixture::new().await;
    let first = f.next(f.connection.revision, 40.0).await;
    let from = first.input.at;
    let sessions = f.state.sessions.clone();
    tokio::time::pause();
    let mut receipt = sessions.settle(f.target(), f.port.clone(), from);
    assert!(futures::poll!(&mut receipt).is_pending());
    tokio::time::advance(Duration::from_secs(31)).await;
    assert_eq!(
        futures::poll!(&mut receipt),
        std::task::Poll::Ready(Err(WriteError::Unavailable))
    );
    tokio::time::resume();
    first.visible();
    assert_eq!(f.delivered(from).await.unwrap().delivered, 1);
    f.stop().await;
}

#[tokio::test]
async fn a_clock_rollback_cannot_hide_a_predecessors_uncertain_delivery() {
    let mut f = Fixture::new().await;
    let revision = f.connection.revision;
    let lost = f.next(revision, 40.0).await;
    let previous = lost.input.at + chrono::TimeDelta::days(1);
    // Simulate the last offer just before the host clock stepped back.
    let sessions = f.state.sessions.clone();
    let owner = sessions.history().observed().unwrap();
    assert_eq!(owner.offered_through(), Some(lost.input.at));
    owner.note_offer(previous);
    drop(lost.commit);
    f.stop().await;
    sessions.watch(
        reqwest::Client::new(),
        f.state.pool.clone(),
        f.connection.clone(),
        None,
    );
    let resumed = f.next(revision, 40.0).await;
    let current = resumed.input.at;
    resumed.visible();
    assert_eq!(owner.offered_through(), Some(previous));
    assert_eq!(f.delivered(current).await, Err(WriteError::Conflict));
    assert_eq!(f.delivered(previous).await, Err(WriteError::Conflict));
    f.stop().await;
}

#[tokio::test]
async fn a_nonempty_poll_can_settle_without_a_graph_change() {
    let mut f = Fixture::new().await;
    let revision = f.connection.revision;
    let first = f.next(revision, 40.0).await;
    let from = first.input.at;
    first.visible();
    assert_eq!(f.delivered(from).await.unwrap().delivered, 1);
    assert_eq!(f.samples.try_recv().unwrap(), (f.connection.id, revision));
    f.control().await;
    f.next(revision, 41.0).await.commit.send(false).unwrap();
    assert_eq!(f.delivered(from).await.unwrap().delivered, 2);
    assert!(f.samples.is_empty());
    f.stop().await;
}

#[tokio::test]
async fn settlement_refuses_another_destination_or_an_unverifiable_binding() {
    let mut f = Fixture::new().await;
    let first = f.next(f.connection.revision, 40.0).await;
    let from = first.input.at;
    first.visible();
    let other = Arc::new(Stalled(mpsc::channel(1).0));
    assert_eq!(
        f.state
            .sessions
            .settle(f.target(), other, DateTime::UNIX_EPOCH)
            .await,
        Err(WriteError::Forbidden)
    );
    f.recorded().await;
    let receipt = f.delivered(from).await.unwrap();
    assert_eq!(receipt.delivered, 1);
    f.state.pool.close().await;
    assert_eq!(f.delivered(from).await, Err(WriteError::Unavailable));
    f.stop().await;
}

#[tokio::test]
async fn a_label_edit_needs_no_history_fence_or_session_restart() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    let body = serde_json::from_value(json!({
        "name": "Renamed",
        "model": f.connection.model.id,
        "address": f.connection.address,
    }))
    .unwrap();
    let change = edit(
        State(f.state.clone()),
        Path(id),
        HeaderMap::new(),
        Json(body),
    );
    assert_eq!(
        timeout(WAIT, change).await.unwrap().unwrap(),
        StatusCode::NO_CONTENT
    );
    let card = store::printer(&f.state.pool, id).await.unwrap().unwrap();
    assert_eq!(card.name, "Renamed");
    assert_eq!(f.state.sessions.watched_revision(id), Some(revision));
    first.visible();
    f.stop().await;
}

#[tokio::test]
async fn removal_waits_for_the_admitted_poll_without_holding_the_fleet_gate() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    let sessions = f.state.sessions.clone();
    f.recorded().await;
    let mut removing = Box::pin(remove(State(f.state.clone()), Path(id), HeaderMap::new()));
    assert!(futures::poll!(&mut removing).is_pending());
    assert!(sessions.configuration().try_lock().is_ok());
    let mut unrelated = Box::pin(sessions.history_fence(Uuid::new_v4()));
    assert!(futures::poll!(&mut unrelated).is_ready());
    // Even with a removal waiting on the fence the printer is still live.
    f.control().await;
    assert!(
        store::session_is_current(&f.state.pool, id, revision)
            .await
            .unwrap()
    );
    first.visible();
    assert_eq!(
        timeout(WAIT, removing).await.unwrap().unwrap(),
        StatusCode::NO_CONTENT
    );
    assert!(!sessions.is_watching(id));
    assert!(
        store::connection(&f.state.pool, id)
            .await
            .unwrap()
            .is_none()
    );
    f.stop().await;
    assert_eq!(f.samples.try_recv().unwrap(), (id, revision));
    assert!(f.samples.is_empty());
}

#[tokio::test]
async fn a_same_address_replacement_cannot_overtake_a_commit_or_inherit_a_pending_poll() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    let state = f.state.clone();
    // Disconnecting a removal request must neither retire the writer nor
    // leave the next edit waiting on an abandoned reservation.
    let mut cancelled = Box::pin(remove(State(state.clone()), Path(id), HeaderMap::new()));
    assert!(futures::poll!(&mut cancelled).is_pending());
    drop(cancelled);
    f.control().await;
    f.recorded().await;
    let next = Uuid::new_v4();
    let p = f.connection.clone();
    let changes = store::Changes {
        name: "Replacement",
        location: None,
        model: p.model,
        target: p.target(),
        reconnect: false,
        camera: None,
        camera_rotation: None,
        revision,
        restart_as: Some(next),
        observed_bambu_version: None,
        developer_mode: None,
        bambu_manual: None,
    };
    let headers = HeaderMap::new();
    let mut editing = Box::pin(apply_edit(&state, &headers, id, changes, &p));
    assert!(futures::poll!(&mut editing).is_pending());
    let mut delivery = state
        .sessions
        .settle(f.target(), f.port.clone(), first.input.at);
    assert!(futures::poll!(&mut delivery).is_pending());
    assert!(state.sessions.configuration().try_lock().is_ok());
    assert!(f.samples.is_empty());
    first.visible();
    timeout(WAIT, editing).await.unwrap().unwrap();
    assert_eq!(
        timeout(WAIT, delivery).await.unwrap(),
        Err(WriteError::Unavailable)
    );
    assert_eq!(
        f.delivered(DateTime::UNIX_EPOCH).await,
        Err(WriteError::StaleSource)
    );
    assert_eq!(f.samples.try_recv().unwrap(), (id, revision));
    assert_eq!(f.samples.try_recv().unwrap(), (id, next));
    assert!(
        store::session_is_current(&state.pool, id, next)
            .await
            .unwrap()
    );
    f.next(next, 41.0).await.visible();
    f.stop().await;
    assert_eq!(f.samples.try_recv().unwrap(), (id, next));
    assert!(f.samples.is_empty());
}

#[tokio::test]
async fn stopping_the_poller_discards_its_backlog_but_does_not_cancel_an_admitted_commit() {
    let mut f = Fixture::new().await;
    let (id, revision) = (f.connection.id, f.connection.revision);
    let first = f.next(revision, 40.0).await;
    f.control().await;
    let sessions = f.state.sessions.clone();
    sessions.stop(id);
    // No database revision change to mask a retired session still submitting.
    assert!(
        store::session_is_current(&f.state.pool, id, revision)
            .await
            .unwrap()
    );
    let mut fence = Box::pin(sessions.history_fence(id));
    assert!(futures::poll!(&mut fence).is_pending());
    first.visible();
    drop(timeout(WAIT, fence).await.unwrap());
    f.stop().await;
    assert_eq!(f.samples.try_recv().unwrap(), (id, revision));
    assert!(f.samples.is_empty());
}
