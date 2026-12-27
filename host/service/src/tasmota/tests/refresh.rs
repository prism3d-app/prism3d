use std::{future::Future, pin::Pin};

use prism3d_contracts::{
    host::identity_v1::bind_caller_audience,
    observations::measurements_v1::{
        MeasurementWriter, Observation, ProducerAccess, ProducerGrant, WriteError, WriteOutcome,
    },
};
use tokio::{sync::Notify, time::timeout};

use super::*;
use crate::power::{Connection as Health, PowerRefresh, Refresh};

#[derive(Default)]
struct Journal {
    inputs: StdMutex<Vec<Observation>>,
    refused: StdMutex<Option<Observation>>,
    entered: Notify,
    resume: Notify,
}

impl Journal {
    fn refuse_first(&self, input: Observation) -> Result<(), WriteError> {
        let mut refused = self.refused.lock().unwrap();
        if refused.is_none() {
            *refused = Some(input);
            return Err(WriteError::Unavailable);
        }
        Ok(())
    }
}

struct Writer {
    access: ProducerAccess,
    journal: Arc<Journal>,
    behavior: Behavior,
}

enum Behavior {
    Commit,
    Pause,
    Fail,
    RefuseFirst,
}

impl MeasurementWriter for Writer {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        input: Observation,
    ) -> Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant, input.series)?;
            match self.behavior {
                Behavior::Pause => {
                    self.journal.entered.notify_one();
                    self.journal.resume.notified().await;
                }
                Behavior::Fail => return Err(WriteError::Unavailable),
                Behavior::RefuseFirst => self.journal.refuse_first(input)?,
                Behavior::Commit => (),
            }
            self.journal.inputs.lock().unwrap().push(input);
            Ok(WriteOutcome::Committed)
        })
    }
}

async fn next(reports: &mut tokio::sync::watch::Receiver<Option<Refresh>>) -> Refresh {
    timeout(Duration::from_secs(5), async {
        loop {
            reports.changed().await.unwrap();
            let report = reports.borrow_and_update().clone().unwrap();
            if report.pending.is_empty() {
                break report;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_single_poll_updates_live_switch_and_selected_meter_but_cannot_send() {
    let plug = Plug::outlet().await;
    let fences = Arc::new(handoff::Fences::default());
    let (mut refresh, _) = PowerRefresh::tasmota(plug.adapter, fences.clone());
    let (grant, devices) = refresh.machines(fences);
    let relay = assignment(Capability::Switch);
    let meter = target(Capability::Power).endpoint;
    let journal = Arc::new(Journal::default());
    let writer = |access| Writer {
        access,
        journal: journal.clone(),
        behavior: Behavior::Commit,
    };
    assert_eq!(
        refresh.capture(relay.endpoint, writer),
        Err(DeviceError::Unsupported)
    );
    refresh.capture(meter, writer).unwrap();
    refresh
        .capture(meter, |_| -> Writer { panic!("second registration") })
        .unwrap();
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    let first = next(&mut reports).await;
    assert_eq!(first.status, Ok(Health::Connected));
    assert_eq!(first.writes.len(), 1);
    assert_eq!(first.writes[&meter], Ok(WriteOutcome::Committed));
    let caller = bind_caller_audience().0.issue(());
    let live = devices
        .current(&grant, &caller, relay.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        live.sample.evidence(),
        Evidence::Switch(Some(SwitchState::Off))
    );
    assert_eq!(live.sample.observed_at(), at(21));

    plug.peer.lock().unwrap().status = Value::Null;
    plug.time.store(26, Ordering::SeqCst);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(5)).await;
    tokio::time::resume();
    let outage = next(&mut reports).await;
    assert_eq!(outage.status, Err(DeviceError::Unavailable));
    assert_eq!(outage.writes[&meter], Ok(WriteOutcome::Committed));
    monitor.shutdown().await.unwrap();
    let inputs = journal.inputs.lock().unwrap();
    assert_eq!(inputs.len(), 2);
    assert_eq!(inputs[0].series, meter.series().unwrap());
    assert_eq!(inputs[0].observed_at, live.sample.observed_at());
    assert_eq!(inputs[1].reading, Reading::Unavailable);
    assert_eq!(inputs[1].observed_at, at(26));
    assert!(plug.peer.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn a_failed_watts_writer_does_not_suppress_energy_or_change_live_state() {
    let plug = Plug::meter().await;
    plug.peer.lock().unwrap().status["StatusSNS"]["ENERGY"]["Total"] = json!(3.5);
    let (mut refresh, adapter) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let power = target(Capability::Power).endpoint;
    let energy = target(Capability::Energy).endpoint;
    let journal = Arc::new(Journal::default());
    for (channel, behavior) in [(power, Behavior::Fail), (energy, Behavior::Commit)] {
        refresh
            .capture(channel, |access| Writer {
                access,
                journal: journal.clone(),
                behavior,
            })
            .unwrap();
    }
    let monitor = refresh.start();
    let report = next(&mut monitor.reports()).await;
    assert_eq!(report.status, Ok(Health::Connected));
    assert_eq!(
        report.writes[&power],
        Err(DeviceError::Submission(WriteError::Unavailable))
    );
    assert_eq!(report.writes[&energy], Ok(WriteOutcome::Committed));
    let live = adapter.hold(power).await.unwrap().latest().unwrap();
    assert_eq!(live.evidence(), watts(42.0));
    monitor.shutdown().await.unwrap();
    let inputs = journal.inputs.lock().unwrap();
    assert_eq!(inputs.len(), 1);
    assert_eq!(inputs[0].series, energy.series().unwrap());
    assert_eq!(inputs[0].observed_at, live.observed_at());
    assert!(plug.peer.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn refused_outage_precedes_recovery_with_its_original_identity() {
    let plug = Plug::meter().await;
    plug.peer.lock().unwrap().status = Value::Null;
    let (mut refresh, _) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let meter = target(Capability::Power).endpoint;
    let journal = Arc::new(Journal::default());
    refresh
        .capture(meter, |access| Writer {
            access,
            journal: journal.clone(),
            behavior: Behavior::RefuseFirst,
        })
        .unwrap();
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    let refused = next(&mut reports).await;
    assert_eq!(
        refused.writes[&meter],
        Err(DeviceError::Submission(WriteError::Unavailable))
    );
    let original = journal.refused.lock().unwrap().unwrap();
    assert_eq!(original.reading, Reading::Unavailable);
    assert_eq!(original.observed_at, at(21));
    plug.peer.lock().unwrap().status = report(17.0);
    plug.time.store(26, Ordering::SeqCst);
    monitor.changed();
    let recovered = next(&mut reports).await;
    assert_eq!(recovered.status, Ok(Health::Connected));
    monitor.shutdown().await.unwrap();
    let inputs = journal.inputs.lock().unwrap();
    assert_eq!(inputs.len(), 2);
    assert_eq!(inputs[0], original);
    assert_eq!(inputs[1].observed_at, at(26));
    assert_eq!(
        inputs[1].reading,
        Reading::Available {
            value: Finite::new(17.0).unwrap(),
            target: None,
            quality: Quality::Measured,
        }
    );
    assert_ne!(inputs[1].id, original.id);
    assert!(plug.peer.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn a_rotation_cannot_silently_drop_a_refused_outage_from_the_same_series() {
    let plug = Plug::meter().await;
    plug.peer.lock().unwrap().status = Value::Null;
    let (mut refresh, adapter) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let meter = target(Capability::Power).endpoint;
    let journal = Arc::new(Journal::default());
    refresh
        .capture(meter, |access| Writer {
            access,
            journal: journal.clone(),
            behavior: Behavior::RefuseFirst,
        })
        .unwrap();
    let monitor = refresh.start();
    let first = next(&mut monitor.reports()).await;
    assert_eq!(
        first.writes[&meter],
        Err(DeviceError::Submission(WriteError::Unavailable))
    );
    let refresh = monitor.shutdown().await.unwrap();
    let backlog = refresh.unresolved().collect::<Vec<_>>();
    assert_eq!(backlog.len(), 1);
    let outage = backlog[0];
    assert_eq!(outage.target(), target(Capability::Power));
    assert_eq!(outage.id(), journal.refused.lock().unwrap().unwrap().id);
    assert_eq!(outage.freshness(at(21)), Freshness::Unavailable);

    // Rotate credentials but preserve the series. Retrying under a new
    // credential must not rewrite the old target or skip ahead to recovery.
    let mut rotated = adapter.registration().await.unwrap();
    rotated.version.revision = Uuid::from_u128(90).into();
    adapter
        .replace(
            source(),
            rotated,
            Connection::loopback(plug.port, MAC, Some("rotated".into())),
        )
        .await
        .unwrap();
    plug.peer.lock().unwrap().password = Some("rotated");
    plug.peer.lock().unwrap().status = report(17.0);
    plug.time.store(26, Ordering::SeqCst);
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    for second in [26, 31] {
        if second == 31 {
            plug.time.store(second, Ordering::SeqCst);
            monitor.changed();
        }
        let status = next(&mut reports).await;
        assert_eq!(status.status, Ok(Health::Connected));
        assert_eq!(status.writes[&meter], Err(DeviceError::SourceChanged));
        let live = adapter.hold(meter).await.unwrap().latest().unwrap();
        assert_eq!(live.observed_at(), at(second));
        assert_eq!(live.evidence(), watts(17.0));
    }
    let mut refresh = monitor.shutdown().await.unwrap();
    assert!(journal.inputs.lock().unwrap().is_empty());
    let unresolved = refresh.unresolved().collect::<Vec<_>>();
    assert_eq!(unresolved.len(), 3);
    assert_eq!(unresolved[0], outage);
    assert_eq!(unresolved[1].target().revision, rotated.version.revision);
    assert_eq!(refresh.stop_capture(meter), unresolved);
    assert!(refresh.unresolved().next().is_none());
}

#[tokio::test]
async fn a_long_backlog_keeps_the_first_outage_before_the_latest_recovery() {
    let plug = Plug::meter().await;
    let (mut refresh, _) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let meter = target(Capability::Power).endpoint;
    let journal = Arc::new(Journal::default());
    refresh
        .capture(meter, |access| Writer {
            access,
            journal: journal.clone(),
            behavior: Behavior::Pause,
        })
        .unwrap();
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(5), journal.entered.notified())
        .await
        .unwrap();
    reports.borrow_and_update();
    // Keep the first submission at t=21 in flight past the 64-slot bound.
    for second in 22..=85 {
        plug.peer.lock().unwrap().status = if second == 24 {
            Value::Null
        } else {
            report(17.0)
        };
        plug.time.store(second, Ordering::SeqCst);
        monitor.changed();
        timeout(Duration::from_secs(5), reports.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(
            reports
                .borrow_and_update()
                .as_ref()
                .unwrap()
                .pending
                .contains(&meter)
        );
    }
    for _ in 0..2 {
        journal.resume.notify_one();
        timeout(Duration::from_secs(5), journal.entered.notified())
            .await
            .unwrap();
    }
    journal.resume.notify_one();
    timeout(Duration::from_secs(5), monitor.shutdown())
        .await
        .unwrap()
        .unwrap();
    let inputs = journal.inputs.lock().unwrap();
    assert_eq!(inputs.len(), 3);
    assert_eq!(inputs[0].observed_at, at(21));
    assert_eq!(inputs[1].observed_at, at(24));
    assert_eq!(inputs[1].reading, Reading::Unavailable);
    assert_eq!(inputs[2].observed_at, at(85));
}

#[tokio::test]
async fn shutdown_drains_the_write_and_a_replacement_cannot_use_the_retired_grant() {
    let plug = Plug::meter().await;
    let (mut refresh, adapter) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let meter = target(Capability::Power).endpoint;
    let journal = Arc::new(Journal::default());
    refresh
        .capture(meter, |access| Writer {
            access,
            journal: journal.clone(),
            behavior: Behavior::Pause,
        })
        .unwrap();
    let monitor = refresh.start();
    timeout(Duration::from_secs(5), journal.entered.notified())
        .await
        .unwrap();
    let shutdown = monitor.shutdown();
    tokio::pin!(shutdown);
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    assert!(adapter.revision.try_write().is_err());
    assert!(adapter.state.try_lock().is_ok());
    journal.resume.notify_one();
    let refresh = shutdown.await.unwrap();
    assert_eq!(journal.inputs.lock().unwrap().len(), 1);

    let mut replacement = registration();
    replacement.version.revision = Uuid::from_u128(90).into();
    replacement.generation = Uuid::from_u128(91).into();
    adapter
        .replace(
            source(),
            replacement,
            Connection::loopback(plug.port, MAC, None),
        )
        .await
        .unwrap();
    plug.time.store(30, Ordering::SeqCst);
    let monitor = refresh.start();
    let report = next(&mut monitor.reports()).await;
    assert_eq!(report.status, Ok(Health::Connected));
    assert!(report.writes.is_empty());
    assert!(adapter.hold(meter).await.is_err());
    monitor.shutdown().await.unwrap();
    assert_eq!(journal.inputs.lock().unwrap().len(), 1);
    assert!(plug.peer.lock().unwrap().sent.is_empty());
}

#[tokio::test]
async fn paused_history_does_not_block_live_polls_or_another_channel() {
    let plug = Plug::meter().await;
    plug.peer.lock().unwrap().status["StatusSNS"]["ENERGY"]["Total"] = json!(3.5);
    let (mut refresh, adapter) =
        PowerRefresh::tasmota(plug.adapter, Arc::new(handoff::Fences::default()));
    let power = target(Capability::Power).endpoint;
    let energy = target(Capability::Energy).endpoint;
    let journal = Arc::new(Journal::default());
    for (channel, behavior) in [(power, Behavior::Pause), (energy, Behavior::Commit)] {
        refresh
            .capture(channel, |access| Writer {
                access,
                journal: journal.clone(),
                behavior,
            })
            .unwrap();
    }
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(5), journal.entered.notified())
        .await
        .unwrap();
    let ready = |report: &Option<Refresh>| {
        report.as_ref().is_some_and(|r| {
            r.pending.contains(&power)
                && r.writes.get(&energy) == Some(&Ok(WriteOutcome::Committed))
        })
    };
    let first = timeout(Duration::from_secs(5), reports.wait_for(ready))
        .await
        .unwrap()
        .unwrap()
        .clone()
        .unwrap();
    assert_eq!(first.status, Ok(Health::Connected));
    assert!(adapter.revision.try_write().is_err());
    plug.peer.lock().unwrap().status = Value::Null;
    plug.time.store(26, Ordering::SeqCst);
    monitor.changed();
    let offline = timeout(
        Duration::from_secs(5),
        reports
            .wait_for(|r| ready(r) && r.as_ref().unwrap().status == Err(DeviceError::Unavailable)),
    )
    .await
    .unwrap()
    .unwrap()
    .clone()
    .unwrap();
    assert!(offline.pending.contains(&power));
    assert_eq!(journal.inputs.lock().unwrap().len(), 2);
    let live = adapter.hold(power).await.unwrap().latest().unwrap();
    assert_eq!(live.freshness(at(26)), Freshness::Unavailable);
    journal.resume.notify_one();
    timeout(Duration::from_secs(5), journal.entered.notified())
        .await
        .unwrap();
    journal.resume.notify_one();
    monitor.shutdown().await.unwrap();
    assert_eq!(journal.inputs.lock().unwrap().len(), 4);
    assert!(adapter.revision.try_write().is_ok());
}
