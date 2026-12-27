use std::{future::Future, num::NonZeroU32, pin::Pin};

use printer_service::power::HistoryError;
use prism3d_contracts::{
    host::devices_v1::publish,
    observations::{
        capture_v1::{Consumer, Phase},
        measurements_v1::{
            CoverageGap, GapReason, HistoryGrant, HistoryPoint, HistoryReader, HistorySlice,
            Latest, Observation, ReadError, TimeRange, WriteOutcome, bind_producer, bind_reader,
        },
    },
    snapshots_v1::History,
};
use prism3d_observations::{Observations, capture::Receipt};
use tokio::sync::Notify;

use super::*;

const BUDGET: NonZeroU32 = NonZeroU32::new(16).unwrap();

async fn owner(row: Assignment) -> (tempfile::TempDir, Observations) {
    let dir = tempfile::tempdir().unwrap();
    let history = History {
        installation: Uuid::from_u128(71).into(),
        timeline: Uuid::from_u128(72).into(),
    };
    let owner = Observations::sqlite(&dir.path().join("readings.db"), history)
        .await
        .unwrap();
    let series = row.endpoint.series().unwrap();
    owner
        .activate(series.source, None, series.generation)
        .await
        .unwrap();
    (dir, owner)
}

fn interval(row: Assignment) -> TimeRange {
    TimeRange::new(row.from, row.from + TimeDelta::minutes(1)).unwrap()
}

#[tokio::test]
async fn same_meter_rebind_never_grants_predecessor_observations() {
    let mut w = Workshop::new(Capability::Power).await;
    let old = w.bind(Capability::Power).await;
    let (_dir, store) = owner(old).await;
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    w.power = w.power.with_history(issuer, Arc::new(store.reader(access)));
    let (producer, writer) = bind_producer(old.endpoint.series().unwrap());
    let sample = w
        .power
        .current(&w.admin, old.key())
        .await
        .unwrap()
        .unwrap()
        .sample;
    assert_eq!(
        publish(
            w.adapter.provider(),
            sample,
            &store.writer(writer),
            &producer
        )
        .await,
        Ok(WriteOutcome::Committed)
    );
    let before = w
        .power
        .history(&w.admin, old.key(), interval(old), BUDGET)
        .await
        .unwrap();
    assert_eq!(before.summary.unwrap().mean.get(), 42.0);
    let [HistoryPoint::Sample(input)] = before.points.as_slice() else {
        panic!("expected one watt reading")
    };
    assert_eq!(input.observed_at, old.from);

    let edit = BindingEdit {
        expected: Some(old.revision),
        ..w.edit(Capability::Power)
    };
    let change = w.power.edit(&w.admin, edit).await.unwrap();
    let new = change.opened.unwrap();
    assert_eq!(change.closed.unwrap().until, Some(new.from));
    assert_eq!(w.power.current(&w.admin, new.key()).await, Ok(None));
    assert_eq!(
        w.power
            .history(&w.admin, old.key(), interval(old), BUDGET)
            .await,
        Err(HistoryError::Device(DeviceError::BindingChanged))
    );
    assert_eq!(
        w.power
            .history(&w.admin, new.key(), interval(old), BUDGET)
            .await,
        Err(HistoryError::Read(ReadError::Forbidden))
    );
    let after = w
        .power
        .history(&w.admin, new.key(), interval(new), BUDGET)
        .await
        .unwrap();
    assert_eq!(after.points, []);
    assert_eq!(after.summary, None);
}

async fn add_meter(w: &Workshop, outlet: Assignment) -> Assignment {
    w.peer.change(|core| {
        core.registry.push(json!({"device_id":Uuid::from_u128(4),"id":Uuid::from_u128(6),"entity_id":"sensor.power"}));
        core.states.push(json!({"entity_id":"sensor.power","state":"0","last_reported":outlet.from,
            "attributes":{"device_class":"power","unit_of_measurement":"W"}}));
    });
    let catalog = w.power.discover(&w.admin).await.unwrap().unwrap();
    let meter = catalog
        .targets()
        .find(|t| t.endpoint.channel.capability == Capability::Power)
        .unwrap();
    let edit = BindingEdit {
        selection: Some(meter),
        ..w.edit(Capability::Power)
    };
    w.power.edit(&w.admin, edit).await.unwrap().opened.unwrap()
}

#[tokio::test]
async fn capture_off_keeps_live_measurements_and_only_explicit_verified_control() {
    let mut w = Workshop::new(Capability::Switch).await;
    let outlet = w.bind(Capability::Switch).await;
    let row = add_meter(&w, outlet).await;
    let range = interval(row);
    assert_eq!(
        w.power.history(&w.admin, row.key(), range, BUDGET).await,
        Err(HistoryError::Read(ReadError::Absent))
    );
    let (_dir, store) = owner(row).await;
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    w.power = w.power.with_history(issuer, Arc::new(store.reader(access)));
    let mut recorder = store
        .recorder(w.identity.clone(), 2.try_into().unwrap())
        .await
        .unwrap();
    let scope = row.scope().unwrap();
    let consumer = Consumer {
        scope,
        requirements: vec![],
    };
    let producer = recorder
        .register(scope.series, vec![consumer], Phase::Idle, row.from)
        .await
        .unwrap();
    w.peer
        .change(|core| core.states[1]["last_reported"] = json!(row.from));
    w.adapter.provider().refresh().await.unwrap();
    let live = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    let Evidence::Measurement { reading, .. } = live.sample.evidence() else {
        panic!("not a meter")
    };
    assert_eq!(
        reading,
        Reading::Available {
            value: Finite::new(0.0).unwrap(),
            target: None,
            quality: Quality::Measured
        }
    );
    let input = Observation {
        series: scope.series,
        id: live.sample.id(),
        observed_at: row.from,
        reading,
    };
    assert_eq!(
        recorder.submit(&producer, input).await,
        Ok(Receipt::Transient)
    );
    let graph = w
        .power
        .history(&w.admin, row.key(), range, BUDGET)
        .await
        .unwrap();
    assert_eq!(
        graph.gaps,
        [CoverageGap {
            over: range,
            reason: GapReason::NotCaptured
        }]
    );
    assert_eq!(graph.points, []);
    assert_eq!(
        w.power.history(&w.admin, outlet.key(), range, BUDGET).await,
        Err(HistoryError::Device(DeviceError::Unsupported))
    );
    assert_eq!(w.sent(), []);
    assert_eq!(w.switch(outlet).await, Ok(SwitchOutcome::Acknowledged));
    w.revoke().await;
    assert_eq!(w.switch(outlet).await, Err(DeviceError::Forbidden));
    assert_eq!(w.sent(), [(target(Capability::Switch), SwitchState::On)]);
}

struct Delayed {
    reader: Arc<dyn HistoryReader>,
    unavailable: std::sync::atomic::AtomicBool,
    ready: Notify,
    resume: Notify,
}

impl HistoryReader for Delayed {
    fn latest<'a>(
        &'a self,
        _: &'a HistoryGrant,
    ) -> Pin<Box<dyn Future<Output = Result<Latest, ReadError>> + Send + 'a>> {
        panic!("a graph cannot use latest")
    }

    fn range<'a>(
        &'a self,
        grant: &'a HistoryGrant,
        range: TimeRange,
        budget: NonZeroU32,
    ) -> Pin<Box<dyn Future<Output = Result<HistorySlice, ReadError>> + Send + 'a>> {
        Box::pin(async move {
            if self.unavailable.load(Ordering::SeqCst) {
                return Err(ReadError::Unavailable);
            }
            let answer = self.reader.range(grant, range, budget).await?;
            self.ready.notify_one();
            self.resume.notified().await;
            Ok(answer)
        })
    }
}

async fn delayed_history() -> (Workshop, Assignment, Arc<Delayed>, tempfile::TempDir) {
    let mut w = Workshop::new(Capability::Energy).await;
    let row = w.bind(Capability::Energy).await;
    let (dir, store) = owner(row).await;
    let (producer, writer) = bind_producer(row.endpoint.series().unwrap());
    let live = w.power.current(&w.admin, row.key()).await.unwrap().unwrap();
    assert_eq!(
        publish(
            w.adapter.provider(),
            live.sample,
            &store.writer(writer),
            &producer
        )
        .await,
        Ok(WriteOutcome::Committed)
    );
    let (issuer, access) = bind_reader(ResourceOwner::Machines);
    let delayed = Arc::new(Delayed {
        reader: Arc::new(store.reader(access)),
        unavailable: false.into(),
        ready: Notify::new(),
        resume: Notify::new(),
    });
    w.power = w.power.with_history(issuer, delayed.clone());
    (w, row, delayed, dir)
}

#[tokio::test]
async fn unavailable_or_silent_history_is_not_an_empty_graph_and_recovers_in_place() {
    let (w, row, delayed, _dir) = delayed_history().await;
    let read = || w.power.history(&w.admin, row.key(), interval(row), BUDGET);
    delayed.unavailable.store(true, Ordering::SeqCst);
    assert_eq!(
        read().await,
        Err(HistoryError::Read(ReadError::Unavailable))
    );
    delayed.unavailable.store(false, Ordering::SeqCst);
    let (result, ()) = tokio::join!(read(), async {
        delayed.ready.notified().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(9)).await;
        tokio::time::resume();
    });
    assert_eq!(result, Err(HistoryError::Read(ReadError::Unavailable)));
    delayed.resume.notify_one();
    let recovered = read().await.unwrap();
    assert_eq!(recovered.summary.unwrap().mean.get(), 1.5);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn revocation_while_observations_answers_discards_the_response() {
    let (w, row, delayed, _dir) = delayed_history().await;
    let read = w.power.history(&w.admin, row.key(), interval(row), BUDGET);
    let (result, ()) = tokio::join!(read, async {
        delayed.ready.notified().await;
        w.revoke().await;
        delayed.resume.notify_one();
    });
    assert_eq!(result, Err(HistoryError::Device(DeviceError::Forbidden)));
}

#[tokio::test]
async fn rebinding_during_a_read_discards_the_old_graph() {
    let (w, row, delayed, _dir) = delayed_history().await;
    let read = w.power.history(&w.admin, row.key(), interval(row), BUDGET);
    let (result, ()) = tokio::join!(read, async {
        delayed.ready.notified().await;
        let edit = BindingEdit {
            expected: Some(row.revision),
            ..w.edit(Capability::Energy)
        };
        let changed = w.power.edit(&w.admin, edit).await.unwrap();
        assert_ne!(changed.opened.unwrap().revision, row.revision);
        delayed.resume.notify_one();
    });
    assert_eq!(
        result,
        Err(HistoryError::Device(DeviceError::BindingChanged))
    );
}
