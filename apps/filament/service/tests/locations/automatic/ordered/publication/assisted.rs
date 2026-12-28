//! One source and one assignment snapshot for assisted and paired publication.

use super::*;
use prism3d_contracts::{
    filament::sensor_bindings_v1::{SensorBindingError, SensorBindingSnapshot},
    host::devices_v1::SourceHold,
    observations::measurements_v1::WriteOutcome,
};
use prism3d_host::power::{AssistedTemperature, ShutdownError};

const TEMPERATURE_REFUSED: Option<DryerStatus> = Some(DryerStatus::Refused(
    DryerError::Temperature(SensorBindingError::Unavailable),
));

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    Refuse,
    Interrupt,
}

struct Recorder {
    owner: Arc<PublisherBindings>,
    attempts: Mutex<Vec<(Sample, BindingRevision)>>,
    gaps: Mutex<Vec<DryerError>>,
    pause: races::Pause,
    fault: Mutex<Option<Fault>>,
}

impl Recorder {
    fn new(rig: &Rig) -> Arc<Self> {
        Arc::new(Self {
            owner: rig.bindings.clone(),
            attempts: Mutex::default(),
            gaps: Mutex::default(),
            pause: races::Pause::default(),
            fault: Mutex::default(),
        })
    }
}

impl AssistedTemperature for Recorder {
    fn record<'a>(
        &'a self,
        grant: &'a SensorBindingGrant,
        before: &'a SensorBindingSnapshot,
        sample: Sample,
        source: Box<dyn SourceHold>,
    ) -> Pin<Box<dyn Future<Output = Result<(), SensorBindingError>> + Send + 'a>> {
        Box::pin(async move {
            let scope = before
                .channels()
                .iter()
                .find(|s| Some(s.series) == sample.target().endpoint.series())
                .unwrap();
            self.attempts.lock().unwrap().push((sample, scope.revision));
            let fault = self.fault.lock().unwrap().take();
            self.pause.after_snapshot().await;
            if fault == Some(Fault::Refuse) {
                return Err(SensorBindingError::Unavailable);
            }
            self.owner
                .record_assisted_temperature(grant, before, sample, source)
                .await?;
            if fault == Some(Fault::Interrupt) {
                panic!("fixture lost the temperature acknowledgement");
            }
            Ok(())
        })
    }

    fn gap(&self, error: DryerError) {
        self.gaps.lock().unwrap().push(error);
    }
}

async fn assign_before_trace(rig: &Rig) {
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query("update place_channels set assigned_at=$1 where retired_at is null")
            .bind(time(rig.at(-500))),
        execute
    )
    .unwrap();
}

#[tokio::test]
async fn temperature_only_uses_the_pre_poll_assignment_and_normalized_sample() {
    for ha in [false, true] {
        let rig = Rig::new(ha).await;
        let original = rig.bind(Capability::Temperature).await;
        assign_before_trace(&rig).await;
        let recorder = Recorder::new(&rig);
        let journal = Arc::new(Journal::default());
        let mut refresh = rig.instrumented(journal.clone());
        refresh
            .capture_assisted_temperature(recorder.clone())
            .unwrap();
        assert_eq!(
            refresh.capture_assisted_temperature(recorder.clone()),
            Err(DeviceError::Ambiguous)
        );
        rig.report(-80, 60., 1.);
        let pause = rig.peer.pause().arm();
        let monitor = refresh.start();
        let mut reports = monitor.reports();
        timeout(Duration::from_secs(10), pause.ready.notified())
            .await
            .unwrap();
        rig.edit(Capability::Temperature, Some(original.revision), true)
            .await
            .unwrap();
        rig.report(-70, 70., 2.);
        pause.resume.notify_one();
        accepted(&mut reports).await;
        // The replacement starts after the trace. A later poll cannot
        // backfill a point from before the assignment.
        monitor.changed();
        accepted(&mut reports).await;
        let owner = monitor.shutdown().await.unwrap();
        assert_eq!(owner.unresolved_temperatures().count(), 0);
        assert!(journal.attempts.lock().unwrap().is_empty());
        let attempts = recorder.attempts.lock().unwrap();
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].1, original.revision);
        assert_eq!(attempts[0].0.observed_at(), rig.at(-80));
        assert_eq!(measurement(attempts[0].0, Unit::Celsius), Some(20.));
        rig.peer.assert_no_commands();
    }
}

async fn graph_advanced(reports: &mut Reports, rig: &Rig) -> Refresh {
    timeout(Duration::from_secs(10), async {
        loop {
            reports.changed().await.unwrap();
            let report = reports.borrow_and_update().clone().unwrap();
            assert_eq!(report.dryers, Some(DryerStatus::Pending));
            if report.pending.is_empty() {
                assert_eq!(
                    report.writes[&rig.target(Capability::Power).endpoint],
                    Ok(WriteOutcome::Committed)
                );
                return report;
            }
        }
    })
    .await
    .expect("the temperature writer blocked graph refresh")
}

#[tokio::test]
async fn a_stalled_temperature_preserves_the_outage_and_recovery_without_blocking_graphs() {
    let rig = Rig::new(false).await;
    rig.bind(Capability::Temperature).await;
    rig.enable().await;
    let recorder = Recorder::new(&rig);
    *recorder.fault.lock().unwrap() = Some(Fault::Refuse);
    let pause = recorder.pause.arm();
    let journal = Arc::new(Journal::default());
    let graph = Arc::new(interruptions::History::default());
    let mut refresh = interruptions::combined(&rig, graph.clone(), journal.clone());
    refresh
        .capture_assisted_temperature(recorder.clone())
        .unwrap();
    rig.report(-80, 60., 1.);
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(10), pause.ready.notified())
        .await
        .unwrap();
    graph_advanced(&mut reports, &rig).await;
    rig.report(-70, 50., 2.);
    rig.peer.disconnect();
    monitor.changed();
    let outage = graph_advanced(&mut reports, &rig).await;
    assert_eq!(outage.status, Err(DeviceError::Unavailable));
    rig.report(-60, 70., 3.);
    monitor.changed();
    let recovery = graph_advanced(&mut reports, &rig).await;
    assert_eq!(recovery.status, Ok(Connection::Connected));
    assert_eq!(
        graph.inputs.lock().unwrap()[1].reading,
        Reading::Unavailable
    );
    assert!(journal.attempts.lock().unwrap().is_empty());

    let shutdown = monitor.shutdown();
    tokio::pin!(shutdown);
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    pause.resume.notify_one();
    let owner = shutdown.await.unwrap();
    assert_eq!(owner.dryer_status(), TEMPERATURE_REFUSED);
    let samples = owner.unresolved_temperatures().collect::<Vec<_>>();
    assert_eq!(samples.len(), 2);
    assert_eq!(samples[0].observed_at(), rig.at(-80));
    assert_eq!(samples[1].observed_at(), rig.at(-60));
    let pairs = owner.unresolved_dryers().collect::<Vec<_>>();
    assert_eq!(pairs.len(), 3);
    assert_eq!(pairs[1].power(), PowerReading::Unavailable);
    assert_eq!(pairs[1].observed_at(), rig.at(-70));
    let monitor = owner.start();
    accepted(&mut monitor.reports()).await;
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.unresolved_temperatures().count(), 0);
    assert_eq!(owner.unresolved_dryers().count(), 0);
    assert_eq!(*journal.attempts.lock().unwrap(), pairs);
    assert_eq!(graph.inputs.lock().unwrap().len(), 3);
    let attempts = recorder.attempts.lock().unwrap();
    assert_eq!(attempts.len(), 3);
    assert_eq!(attempts[0], attempts[1]);
    assert_eq!(attempts[1].0, samples[0]);
    assert_eq!(attempts[2].0, samples[1]);
    assert!(recorder.gaps.lock().unwrap().is_empty());
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn interrupted_temperature_retries_before_power_and_never_replays_an_accepted_sibling() {
    let rig = Rig::new(false).await;
    let sensor = rig.bind(Capability::Temperature).await;
    rig.enable().await;
    let session = rig.manual_plan(-100).await;
    let recorder = Recorder::new(&rig);
    *recorder.fault.lock().unwrap() = Some(Fault::Interrupt);
    let pause = recorder.pause.arm();
    let journal = Arc::new(Journal::default());
    let mut refresh = rig.instrumented(journal.clone());
    refresh
        .capture_assisted_temperature(recorder.clone())
        .unwrap();
    rig.report(-80, 60., 1.);
    let monitor = refresh.start();
    timeout(Duration::from_secs(10), pause.ready.notified())
        .await
        .unwrap();
    pause.resume.notify_one();
    let Err(ShutdownError::Publication { cause, owner }) = monitor.shutdown().await else {
        panic!("interruption must retain the owner");
    };
    assert!(cause.is_panic());
    assert_eq!(owner.dryer_status(), TEMPERATURE_REFUSED);
    let sample = owner.unresolved_temperatures().next().unwrap();
    let witness = (
        sensor.revision.into(),
        sample.id().into(),
        rig.at(-80).timestamp(),
        0,
        20.,
    );
    assert_eq!(rig.witnesses().await, [witness]);
    assert!(journal.attempts.lock().unwrap().is_empty());
    *journal.lose.lock().unwrap() = true;
    let monitor = owner.start();
    assert_eq!(next(&mut monitor.reports()).await.dryers, REFUSED);
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.unresolved_temperatures().count(), 0);
    assert_eq!(owner.unresolved_dryers().count(), 1);
    let monitor = owner.start();
    accepted(&mut monitor.reports()).await;
    monitor.shutdown().await.unwrap();
    assert_eq!(rig.witnesses().await, [witness]);
    rig.only_plan(session, "active", Some(20.)).await;
    let attempts = recorder.attempts.lock().unwrap();
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0], attempts[1]);
    assert_eq!(
        *journal.receipts.lock().unwrap(),
        [
            Ok(DryerWriteOutcome::Committed),
            Ok(DryerWriteOutcome::Duplicate)
        ]
    );
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn a_rotated_target_latches_one_gap_and_fences_the_refused_temperature_and_power() {
    let rig = Rig::new(true).await;
    rig.bind(Capability::Temperature).await;
    rig.enable().await;
    let recorder = Recorder::new(&rig);
    *recorder.fault.lock().unwrap() = Some(Fault::Refuse);
    let journal = Arc::new(Journal::default());
    let mut refresh = rig.instrumented(journal.clone());
    refresh
        .capture_assisted_temperature(recorder.clone())
        .unwrap();
    rig.report(-80, 60., 1.);
    let monitor = refresh.start();
    let mut reports = monitor.reports();
    assert_eq!(next(&mut reports).await.dryers, TEMPERATURE_REFUSED);
    fences::rotate(rig.peer.host()).await;
    let error = DryerError::Source(DeviceError::SourceChanged);
    for second in [-70, -60] {
        rig.report(second, 0., 2.);
        monitor.changed();
        assert_eq!(
            next(&mut reports).await.dryers,
            Some(DryerStatus::Gap(error))
        );
    }
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.unresolved_temperatures().count(), 2);
    assert_eq!(owner.unresolved_dryers().count(), 2);
    assert_eq!(*recorder.gaps.lock().unwrap(), [error]);
    assert_eq!(recorder.attempts.lock().unwrap().len(), 1);
    assert!(journal.attempts.lock().unwrap().is_empty());
    rig.peer.assert_no_commands();
}
