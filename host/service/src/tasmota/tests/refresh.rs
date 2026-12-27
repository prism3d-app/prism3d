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
    entered: Notify,
    resume: Notify,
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
                Behavior::Commit => (),
            }
            self.journal.inputs.lock().unwrap().push(input);
            Ok(WriteOutcome::Committed)
        })
    }
}

async fn next(reports: &mut tokio::sync::watch::Receiver<Option<Refresh>>) -> Refresh {
    timeout(Duration::from_secs(5), reports.changed())
        .await
        .unwrap()
        .unwrap();
    reports.borrow_and_update().clone().unwrap()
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
    assert!(adapter.state.try_lock().is_err());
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
