//! Exercise Host's paired publisher. The writer fixture can refuse a
//! submission or lose a real receipt; it never constructs dryer evidence.

use super::*;
use prism3d_contracts::{
    filament::sensor_bindings_v1::SensorBindingHold,
    observations::dryer_inputs_v1::{
        DryerInput, DryerInputWriteGrant, DryerInputWriter, DryerWriteError, DryerWriteOutcome,
        PowerReading,
    },
};
use prism3d_host::power::{Connection, DryerError, DryerStatus, PowerRefresh, Refresh};
use tokio::{sync::watch, time::timeout};

mod assisted;
mod fences;
mod interruptions;

type Reports = watch::Receiver<Option<Refresh>>;
type Receipt = Result<DryerWriteOutcome, DryerWriteError>;

#[derive(Default)]
struct Journal {
    attempts: Mutex<Vec<DryerInput>>,
    receipts: Mutex<Vec<Receipt>>,
    pause: races::Pause,
    refuse: Mutex<bool>,
    conflict: Mutex<bool>,
    lose: Mutex<bool>,
    interrupt: Mutex<bool>,
}

struct Writer<W> {
    owner: W,
    journal: Arc<Journal>,
}

impl<W: DryerInputWriter> DryerInputWriter for Writer<W> {
    fn submit<'a>(
        &'a self,
        grant: &'a DryerInputWriteGrant,
        hold: &'a SensorBindingHold,
        input: DryerInput,
    ) -> Pin<Box<dyn Future<Output = Receipt> + Send + 'a>> {
        Box::pin(async move {
            self.journal.attempts.lock().unwrap().push(input);
            self.journal.pause.after_snapshot().await;
            if *self.journal.refuse.lock().unwrap() {
                return Err(DryerWriteError::Unavailable);
            }
            if *self.journal.conflict.lock().unwrap() {
                return Err(DryerWriteError::Conflict);
            }
            let receipt = self.owner.submit(grant, hold, input).await;
            self.journal.receipts.lock().unwrap().push(receipt);
            if std::mem::take(&mut *self.journal.interrupt.lock().unwrap()) {
                panic!("fixture interrupted a paired writer after acceptance");
            }
            if std::mem::take(&mut *self.journal.lose.lock().unwrap()) {
                return Err(DryerWriteError::Unavailable);
            }
            receipt
        })
    }
}

impl Rig {
    fn instrumented(&self, journal: Arc<Journal>) -> PowerRefresh {
        let mut refresh = PowerRefresh::independent(
            self.peer.provider.clone(),
            Arc::new(Access(bind_caller_audience().1)),
        );
        refresh
            .capture_dryers(self.source.clone(), self.bindings.clone(), |access| {
                Writer {
                    owner: self.observations.dryer_writer(access),
                    journal,
                }
            })
            .unwrap();
        refresh
    }

    pub(super) fn publisher(&self) -> PowerRefresh {
        self.instrumented(Arc::default())
    }

    fn report(&self, second: i64, watts: f64, kwh: f64) {
        self.peer.report(Point {
            at: self.at(second),
            watts: Some(watts),
            kwh,
        });
    }
}

async fn next(reports: &mut Reports) -> Refresh {
    timeout(Duration::from_secs(10), async {
        loop {
            reports.changed().await.unwrap();
            let report = reports.borrow_and_update().clone().unwrap();
            assert!(report.writes.is_empty() && report.pending.is_empty());
            if report.dryers != Some(DryerStatus::Pending) {
                break report;
            }
        }
    })
    .await
    .expect("publisher stalled")
}

pub(super) async fn accepted(reports: &mut Reports) {
    let report = next(reports).await;
    assert_eq!(report.status, Ok(Connection::Connected));
    assert_eq!(report.dryers, Some(DryerStatus::Idle));
}

const REFUSED: Option<DryerStatus> = Some(DryerStatus::Refused(DryerError::Writer(
    DryerWriteError::Unavailable,
)));

pub(super) async fn interrupted(rig: &Rig) {
    let journal = Arc::new(Journal::default());
    *journal.refuse.lock().unwrap() = true;
    rig.report(-235, 99., 999.);
    rig.peer.disconnect();
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    let failed = next(&mut reports).await;
    assert_eq!(failed.status, Err(DeviceError::Unavailable));
    assert_eq!(failed.dryers, REFUSED);

    // Reconnect before the detector wakes. This time lose the receipt
    // after the outage has actually committed.
    *journal.refuse.lock().unwrap() = false;
    *journal.lose.lock().unwrap() = true;
    rig.report(-234, 70., 101.);
    monitor.changed();
    let recovered = next(&mut reports).await;
    assert_eq!(recovered.status, Ok(Connection::Connected));
    assert_eq!(recovered.dryers, REFUSED);
    rig.report(-220, 80., 101.);
    monitor.changed();
    accepted(&mut reports).await;
    monitor.shutdown().await.unwrap();
    assert_eq!(rig.checkpoint().await, (0, false));
    let attempts = journal.attempts.lock().unwrap();
    assert_eq!(attempts.len(), 5);
    assert_eq!(attempts[0].observed_at(), rig.at(-235));
    assert_eq!(attempts[0].power(), PowerReading::Unavailable);
    assert_eq!(attempts[0].energy(), None);
    assert_eq!(attempts[1], attempts[0]);
    assert_eq!(attempts[2], attempts[0]);
    assert_eq!(attempts[3].observed_at(), rig.at(-234));
    assert_eq!(attempts[4].observed_at(), rig.at(-220));
    assert_eq!(
        *journal.receipts.lock().unwrap(),
        [
            Ok(DryerWriteOutcome::Committed),
            Ok(DryerWriteOutcome::Duplicate),
            Ok(DryerWriteOutcome::Committed),
            Ok(DryerWriteOutcome::Committed),
        ]
    );
}

#[tokio::test]
async fn a_reset_across_missing_energy_survives_a_checkpoint_and_later_increase() {
    for ha in [false, true] {
        let rig = Rig::new(ha).await;
        rig.enable().await;
        rig.submit(&[(-85, Some(80.), 10.), (-75, Some(81.), 15.)])
            .await;
        rig.report(-65, 82., 15.);
        rig.peer.counter(None);
        let monitor = rig.publisher().start();
        accepted(&mut monitor.reports()).await;
        monitor.shutdown().await.unwrap();
        *rig.server.fault.lock().unwrap() = None;
        rig.wait(3, false).await;
        assert_eq!(rig.sessions().await[0]["status"], "active");
        rig.submit(&[
            (-55, Some(75.), 12.),
            (-40, Some(0.), 16.),
            (-20, Some(0.), 17.),
        ])
        .await;
        rig.wait(6, false).await;
        let sessions = rig.sessions().await;
        assert_eq!(sessions[0]["ended_at"], json!(rig.at(-40)));
        assert_eq!(sessions[0]["energy_kwh"], Value::Null);
    }
}

#[tokio::test]
async fn a_retained_slot_with_a_matching_time_is_not_counter_evidence_from_this_poll() {
    for ha in [false, true] {
        let rig = Rig::new(ha).await;
        let power = rig.bind(Capability::Power).await;
        let energy = rig.bind(Capability::Energy).await;
        rig.configure().await;
        let journal = Arc::new(Journal::default());
        rig.report(-80, 52., 9.);
        rig.peer.counter(Some(rig.at(-60)));
        let monitor = rig.instrumented(journal.clone()).start();
        let mut reports = monitor.reports();
        accepted(&mut reports).await;
        // The live counter is now at -60. This poll only sent an older one.
        rig.report(-60, 63., 8.);
        rig.peer.counter(Some(rig.at(-70)));
        monitor.changed();
        accepted(&mut reports).await;
        // Only energy changes. Never replace the previously accepted pair.
        rig.report(-60, 63., 9.);
        monitor.changed();
        accepted(&mut reports).await;
        rig.report(-40, 0., 12.);
        monitor.changed();
        accepted(&mut reports).await;
        monitor.shutdown().await.unwrap();
        let attempts = journal.attempts.lock().unwrap();
        assert_eq!(attempts.len(), 3);
        assert_eq!(attempts[0].energy(), None);
        assert_eq!(attempts[1].observed_at(), rig.at(-60));
        assert_eq!(attempts[1].energy(), None);
        assert_eq!(attempts[2].energy().unwrap().get(), 12.);
        let binding = attempts[2].binding();
        assert_eq!(binding.power().revision, power.revision);
        assert_eq!(binding.energy().unwrap().revision, energy.revision);
        assert_ne!(
            binding.power().series.device,
            binding.energy().unwrap().series.device
        );
        rig.peer.assert_no_commands();
    }
}

#[tokio::test]
async fn a_power_id_cannot_change_watts_or_adopt_an_energy_only_update() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    rig.report(-50, 70., 8.);
    rig.peer.counter(None);
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    accepted(&mut reports).await;
    rig.report(-50, 70., 10.);
    monitor.changed();
    accepted(&mut reports).await;
    rig.report(-50, 0., 10.);
    monitor.changed();
    let conflict = next(&mut reports).await;
    assert_eq!(
        conflict.dryers,
        Some(DryerStatus::Gap(DryerError::Source(
            DeviceError::InvalidReading
        )))
    );
    monitor.shutdown().await.unwrap();
    let attempts = journal.attempts.lock().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].energy(), None);
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn an_older_power_report_cannot_anchor_a_new_counter() {
    let rig = Rig::new(true).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    rig.report(-50, 70., 8.);
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    accepted(&mut reports).await;
    rig.report(-60, 0., 9.);
    rig.peer.counter(Some(rig.at(-40)));
    monitor.changed();
    accepted(&mut reports).await;
    monitor.shutdown().await.unwrap();
    let attempts = journal.attempts.lock().unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].energy().unwrap().get(), 8.);
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn disabled_detection_collects_nothing_and_an_unreadable_policy_is_not_disabled() {
    let rig = Rig::new(false).await;
    rig.bind(Capability::Power).await;
    let journal = Arc::new(Journal::default());
    let mut owner = rig.instrumented(journal.clone());
    let duplicate = owner.capture_dryers(rig.source.clone(), rig.bindings.clone(), |access| {
        rig.observations.dryer_writer(access)
    });
    assert_eq!(duplicate, Err(DeviceError::Ambiguous));
    rig.report(-50, 77., 12.);
    let monitor = owner.start();
    let mut reports = monitor.reports();
    accepted(&mut reports).await;
    rig.db.close().await;
    monitor.changed();
    let unavailable = next(&mut reports).await;
    assert_eq!(unavailable.status, Ok(Connection::Connected));
    assert_eq!(
        unavailable.dryers,
        Some(DryerStatus::Gap(DryerError::Bindings(
            prism3d_contracts::filament::sensor_bindings_v1::SensorBindingError::Unavailable
        )))
    );
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.dryer_status(), unavailable.dryers);
    assert!(journal.attempts.lock().unwrap().is_empty());
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn a_disabled_interval_cannot_acknowledge_an_uncertain_write() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    *journal.lose.lock().unwrap() = true;
    rig.report(-50, 0., 12.);
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    assert_eq!(next(&mut reports).await.dryers, REFUSED);
    expect(workshop_client("admin").delete(&rig.server.url), 204).await;
    monitor.changed();
    let disabled = next(&mut reports).await;
    assert_eq!(
        disabled.dryers,
        Some(DryerStatus::Gap(DryerError::Writer(
            DryerWriteError::StaleBinding
        )))
    );
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(
        owner.unresolved_dryers().collect::<Vec<_>>(),
        *journal.attempts.lock().unwrap()
    );
    assert_eq!(
        *journal.receipts.lock().unwrap(),
        [Ok(DryerWriteOutcome::Committed)]
    );
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn capacity_exhaustion_stops_publication_instead_of_coalescing_a_gap() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.report(-100, 49., 10.);
    let journal = Arc::new(Journal::default());
    *journal.refuse.lock().unwrap() = true;
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    assert_eq!(next(&mut reports).await.dryers, REFUSED);
    for second in -99..=-37 {
        rig.report(second, 50., 10.);
        if second == -90 {
            rig.peer.disconnect();
        }
        monitor.changed();
        assert_eq!(next(&mut reports).await.dryers, REFUSED);
    }
    *journal.refuse.lock().unwrap() = false;
    let gap = Some(DryerStatus::Gap(DryerError::Full));
    for second in [-36, -35] {
        rig.report(second, 0., 11.);
        monitor.changed();
        assert_eq!(next(&mut reports).await.dryers, gap);
    }
    let refresh = monitor.shutdown().await.unwrap();
    assert_eq!(refresh.dryer_status(), gap);
    let pending = refresh.unresolved_dryers().collect::<Vec<_>>();
    assert_eq!(pending.len(), 64);
    assert_eq!(pending[0].observed_at(), rig.at(-100));
    assert_eq!(pending[10].power(), PowerReading::Unavailable);
    assert_eq!(pending[63].observed_at(), rig.at(-37));
    assert!(journal.receipts.lock().unwrap().is_empty());
    rig.peer.assert_no_commands();
}
