//! The release supplies capture history, not a graph or an inferred outage.

use super::*;
use filament_service::place_climate::{
    DetectorCapture, DetectorWindow, DrainError, PlaceDevices, PlaceMonitor, PlaceReading,
};
use prism3d_contracts::observations::{capture_v1::Sampling, dryer_inputs_v1::DryerInputScope};
use prism3d_host::power::{DryerStatus, PowerRefresh};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::RwLock;

mod admission;
pub(super) use admission::from_supervisor;

#[derive(Clone, Default)]
pub(super) struct Policy {
    reduced: Arc<RwLock<Option<(Capability, Sampling)>>>,
    interrupted: Arc<AtomicBool>,
}

impl Policy {
    pub(super) fn port(&self) -> DetectorCapture {
        let policy = self.clone();
        let interrupted = self.interrupted.clone();
        DetectorCapture::new(
            move |_| {
                let guard = policy.reduced.clone().try_read_owned().unwrap();
                let setting = |role| match *guard {
                    Some((key, value)) if key == role => value,
                    _ => Sampling::Full,
                };
                DetectorWindow {
                    power: setting(Capability::Power),
                    energy: Some(setting(Capability::Energy)),
                    interrupted: policy.interrupted.load(Ordering::SeqCst),
                    guard: Box::new(guard),
                }
            },
            move |source| {
                assert_eq!(source, registration());
                interrupted.store(true, Ordering::SeqCst);
            },
        )
    }
}

pub(super) fn registration() -> SensorSource {
    SensorSource {
        id: id(1),
        generation: id(3),
    }
}

impl Rig {
    pub(super) fn refresh(&self) -> PowerRefresh {
        PowerRefresh::independent(
            self.peer.provider.clone(),
            Arc::new(Access(bind_caller_audience().1)),
        )
    }

    pub(super) fn monitor(&self) -> PlaceMonitor {
        self.try_monitor().unwrap()
    }

    fn try_monitor(&self) -> Result<PlaceMonitor, DeviceError> {
        self.server
            .sources
            .clone()
            .monitor(self.refresh(), registration(), |access| {
                self.observations.dryer_writer(access)
            })
    }

    async fn tail(&self, scope: DryerInputScope) -> u64 {
        // Inspect committed evidence through a fresh, independently granted
        // reader. A paused worker alone cannot prove recording stopped.
        let (issuer, access) = bind_dryer_reader(id(621));
        self.observations
            .dryer_reader(access)
            .catch_up(&issuer.issue(scope), None, NonZeroU32::new(128).unwrap())
            .await
            .unwrap()
            .next()
            .position
    }
}

#[tokio::test]
async fn losing_the_poll_loop_never_confirms_a_drain() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.peer.interrupt_monitor();
    let mut monitor = rig.monitor();
    let mut reports = monitor.running().unwrap().reports();
    assert!(
        tokio::time::timeout(Duration::from_secs(10), reports.changed())
            .await
            .unwrap()
            .is_err()
    );
    assert_eq!(monitor.retire().await, Err(DrainError::Monitor));
    assert_eq!(monitor.retire().await, Err(DrainError::Monitor));
    assert_eq!(
        monitor.retire_after_review().await.err(),
        Some(DrainError::Monitor)
    );
    assert!(!monitor.retry());
    rig.wait(0, true).await;
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn an_unreadable_inventory_cannot_confirm_review_or_release_the_source() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.db.close().await;
    let mut monitor = rig.monitor();
    let mut reports = monitor.running().unwrap().reports();
    let report = tokio::time::timeout(Duration::from_secs(10), reports.changed()).await;
    report.unwrap().unwrap();
    assert_eq!(monitor.retire().await, Err(DrainError::Gap));
    assert_eq!(
        monitor.retire_after_review().await.err(),
        Some(DrainError::Unsettled)
    );
    assert!(monitor.unresolved().is_some());
    assert_eq!(rig.try_monitor().err(), Some(DeviceError::Ambiguous));
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn a_source_cannot_be_replaced_until_its_publisher_has_drained() {
    let rig = Rig::new(false).await;
    let mut first = rig.monitor();
    assert_eq!(rig.try_monitor().err(), Some(DeviceError::Ambiguous));
    first.retire().await.unwrap();
    let mut next = rig.monitor();
    next.retire().await.unwrap();
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn disabling_during_provider_io_excludes_that_batch_before_acceptance() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let scope = rig.bindings.current(&rig.source).await.unwrap().dryers()[0];
    rig.peer.report(Point {
        at: rig.at(-60),
        watts: Some(55.),
        kwh: 8.,
    });
    let pause = rig.peer.pause().arm();
    let mut monitor = rig.monitor();
    let mut reports = monitor.running().unwrap().reports();
    tokio::time::timeout(Duration::from_secs(5), pause.ready.notified())
        .await
        .unwrap();
    *rig.server.capture.reduced.write().await = Some((Capability::Power, Sampling::Off));
    pause.resume.notify_one();
    publication::accepted(&mut reports).await;
    monitor.retire().await.unwrap();
    assert_eq!(rig.tail(scope).await, 0);
    rig.wait(0, true).await;
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn capture_loss_never_records_hidden_standby_or_backfills_after_silence() {
    for change in [
        Some((Capability::Power, Sampling::Off)),
        Some((Capability::Energy, Sampling::OnChange)),
        None,
    ] {
        let rig = Rig::new(false).await;
        rig.enable().await;
        let scope = rig.bindings.current(&rig.source).await.unwrap().dryers()[0];
        rig.submit(&[(-80, Some(60.), 7.), (-70, Some(55.), 7.)])
            .await;
        *rig.server.fault.lock().unwrap() = None;
        rig.wait(2, false).await;
        assert_eq!(rig.sessions().await[0]["status"], "active");
        let policy = &rig.server.capture;
        if let Some(setting) = change {
            *policy.reduced.write().await = Some(setting);
        } else {
            // No provider reading between the edit and its reversal.
            let mut setting = policy.reduced.write().await;
            *setting = Some((Capability::Power, Sampling::Off));
            policy.interrupted.store(true, Ordering::SeqCst);
            *setting = None;
        }
        rig.wait(2, true).await;
        // Even if the policy becomes sufficient again, the old detector
        // stays in review until the Admin opens a fresh interval.
        *policy.reduced.write().await = None;
        rig.submit(&[(-60, Some(0.), 8.), (-40, Some(0.), 8.)])
            .await;
        assert_eq!(rig.tail(scope).await, 2);
        let session = &rig.sessions().await[0];
        assert_eq!(session["reason"], "interrupted");
        assert_eq!(session["ended_at"], Value::Null);
        assert_eq!(rig.checkpoint().await, (2, true));
        assert!(
            rig.bindings
                .current(&rig.source)
                .await
                .unwrap()
                .dryers()
                .is_empty()
        );
        rig.peer.assert_no_commands();
    }
}

#[tokio::test]
async fn a_publisher_gap_reaches_the_existing_review_surface_without_a_later_input() {
    let rig = Rig::new(true).await;
    rig.enable().await;
    rig.peer.report(Point {
        at: rig.at(-70),
        watts: Some(60.),
        kwh: 7.,
    });
    let mut monitor = rig.monitor();
    let mut reports = monitor.running().unwrap().reports();
    publication::accepted(&mut reports).await;
    // Hold the worker before the gap so registration cannot be released
    // merely because the capture policy has already excluded the detector.
    let pause = rig.server.pause.arm();
    *rig.server.fault.lock().unwrap() = None;
    support::advance(Duration::from_secs(1)).await;
    tokio::time::timeout(Duration::from_secs(10), pause.ready.notified())
        .await
        .unwrap();
    rig.peer.report(Point {
        at: rig.at(-60),
        watts: None,
        kwh: 7.,
    });
    rig.peer.disconnect();
    assert_eq!(
        rig.peer.provider.discover().await,
        Err(DeviceError::Unavailable)
    );
    rig.peer.report(Point {
        at: rig.at(-50),
        watts: Some(0.),
        kwh: 7.,
    });
    monitor.running().unwrap().changed();
    let gap = tokio::time::timeout(
        Duration::from_secs(10),
        reports
            .wait_for(|r| matches!(r.as_ref().and_then(|r| r.dryers), Some(DryerStatus::Gap(_)))),
    )
    .await
    .unwrap()
    .unwrap();
    drop(gap);
    assert_eq!(monitor.retire().await, Err(DrainError::Gap));
    assert_eq!(
        monitor.retire_after_review().await.err(),
        Some(DrainError::Gap)
    );
    assert_eq!(rig.try_monitor().err(), Some(DeviceError::Ambiguous));
    pause.resume.notify_one();
    rig.wait(1, true).await;
    let result = expect(workshop_client("guest").get(&rig.server.url), 200).await;
    assert_eq!(result["input_review"], true);
    assert_eq!(monitor.retire().await, Err(DrainError::Gap));
    assert!(!monitor.retry());
    let evidence = monitor.retire_after_review().await.unwrap();
    assert!(evidence.pairs.is_empty());
    let mut replacement = rig.monitor();
    replacement.retire().await.unwrap();
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn live_roles_remain_available_without_detector_or_history_capture() {
    for mode in [Mode::Bundled, Mode::Standalone] {
        let rig = Rig::new(mode == Mode::Bundled).await;
        rig.bind(Capability::Temperature).await;
        rig.enable().await;
        *rig.server.capture.reduced.write().await = Some((Capability::Power, Sampling::Off));
        let (caller, audience) = bind_caller_audience();
        let refresh =
            PowerRefresh::independent(rig.peer.provider.clone(), Arc::new(Access(audience)));
        let live = PlaceDevices::local(rig.db.pool.clone(), mode, |owner| refresh.filament(owner))
            .unwrap();
        rig.peer.report(Point {
            at: rig.at(-40),
            watts: Some(45.),
            kwh: 3.,
        });
        let mut monitor = rig
            .server
            .sources
            .monitor(refresh, registration(), |access| {
                rig.observations.dryer_writer(access)
            })
            .unwrap();
        publication::accepted(&mut monitor.running().unwrap().reports()).await;
        for (role, unit, value) in [
            (Capability::Temperature, Unit::Celsius, 20.),
            (Capability::Power, Unit::Watts, 45.),
        ] {
            let reading = live
                .current(&caller.issue(false), id(4), role)
                .await
                .unwrap();
            assert_eq!(measured(reading), (unit, value));
        }
        monitor.retire().await.unwrap();
        monitor.retire().await.unwrap();
        assert!(!monitor.retry());
        rig.peer.assert_no_commands();
    }
}

fn measured(reading: PlaceReading) -> (Unit, f64) {
    match reading {
        PlaceReading::Observed {
            unit,
            reading: Reading::Available { value, .. },
            ..
        } => (unit, value.get()),
        _ => panic!("expected a current measurement, got {reading:?}"),
    }
}
