use super::*;
use prism3d_contracts::observations::measurements_v1::{
    MeasurementWriter, Observation, ProducerAccess, ProducerGrant, WriteError, WriteOutcome,
};
use prism3d_host::power::{PowerMonitor, ShutdownError};

#[derive(Default)]
struct History {
    inputs: Mutex<Vec<Observation>>,
    pause: races::Pause,
    interrupt: Mutex<bool>,
}

struct Graph(ProducerAccess, Arc<History>);

impl MeasurementWriter for Graph {
    fn submit<'a>(
        &'a self,
        grant: &'a ProducerGrant,
        input: Observation,
    ) -> Pin<Box<dyn Future<Output = Result<WriteOutcome, WriteError>> + Send + 'a>> {
        Box::pin(async move {
            self.0.authorize(grant, input.series)?;
            self.1.pause.after_snapshot().await;
            if std::mem::take(&mut *self.1.interrupt.lock().unwrap()) {
                panic!("fixture interrupted a graph writer");
            }
            self.1.inputs.lock().unwrap().push(input);
            Ok(WriteOutcome::Committed)
        })
    }
}

fn combined(rig: &Rig, history: Arc<History>, journal: Arc<Journal>) -> PowerRefresh {
    let mut refresh = rig.instrumented(journal);
    let endpoint = rig.target(Capability::Power).endpoint;
    refresh
        .capture(endpoint, |access| Graph(access, history))
        .unwrap();
    refresh
}

async fn settled(reports: &mut Reports) -> Refresh {
    timeout(Duration::from_secs(10), async {
        loop {
            reports.changed().await.unwrap();
            let report = reports.borrow_and_update().clone().unwrap();
            if report.pending.is_empty() && report.dryers != Some(DryerStatus::Pending) {
                break report;
            }
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_discovery_outage_precedes_graph_recovery_but_lacks_paired_provenance() {
    let rig = Rig::new(true).await;
    rig.enable().await;
    let history = Arc::new(History::default());
    let journal = Arc::new(Journal::default());
    rig.report(-80, 80., 12.);
    let monitor = combined(&rig, history.clone(), journal.clone()).start();
    let mut reports = monitor.reports();
    assert_eq!(settled(&mut reports).await.dryers, Some(DryerStatus::Idle));
    rig.report(-70, 55., 13.);
    rig.peer.disconnect();
    assert_eq!(
        rig.peer.provider.discover().await,
        Err(DeviceError::Unavailable)
    );
    // Even another discovery must not consume the outage.
    rig.report(-60, 70., 14.);
    rig.peer.provider.discover().await.unwrap();
    monitor.changed();
    let recovered = settled(&mut reports).await;
    monitor.shutdown().await.unwrap();
    let graph = history.inputs.lock().unwrap();
    assert_eq!(graph.len(), 3);
    assert_eq!(graph[1].observed_at, rig.at(-70));
    assert_eq!(graph[1].reading, Reading::Unavailable);
    assert_eq!(graph[2].observed_at, rig.at(-60));
    assert_eq!(journal.attempts.lock().unwrap().len(), 1);
    assert_eq!(
        recovered.dryers,
        Some(DryerStatus::Gap(DryerError::UnscopedOutage))
    );
    rig.peer.assert_no_commands();
}

async fn interrupted(monitor: PowerMonitor) -> PowerRefresh {
    let Err(ShutdownError::Publication { cause, owner }) = monitor.shutdown().await else {
        panic!("an interrupted child must return its drained owner");
    };
    assert!(cause.is_panic());
    *owner
}

#[tokio::test]
async fn an_interrupted_pair_restarts_with_its_exact_id_before_the_backlog() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    *journal.interrupt.lock().unwrap() = true;
    let barrier = journal.pause.arm();
    rig.report(-80, 80., 12.);
    let monitor = rig.instrumented(journal.clone()).start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(10), barrier.ready.notified())
        .await
        .unwrap();
    reports.borrow_and_update();
    rig.report(-70, 60., 13.);
    monitor.changed();
    timeout(Duration::from_secs(10), reports.changed())
        .await
        .unwrap()
        .unwrap();
    barrier.resume.notify_one();
    let refresh = interrupted(monitor).await;
    assert_eq!(refresh.dryer_status(), REFUSED);
    let pending = refresh.unresolved_dryers().collect::<Vec<_>>();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0].observed_at(), rig.at(-80));
    assert_eq!(pending[1].observed_at(), rig.at(-70));
    let monitor = refresh.start();
    accepted(&mut monitor.reports()).await;
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.unresolved_dryers().count(), 0);
    assert_eq!(
        *journal.attempts.lock().unwrap(),
        [pending[0], pending[0], pending[1]]
    );
    assert_eq!(
        *journal.receipts.lock().unwrap(),
        [
            Ok(DryerWriteOutcome::Committed),
            Ok(DryerWriteOutcome::Duplicate),
            Ok(DryerWriteOutcome::Committed),
        ]
    );
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn an_interrupted_graph_writer_drains_the_pair_and_never_resubmits_its_receipt() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let history = Arc::new(History::default());
    let journal = Arc::new(Journal::default());
    *history.interrupt.lock().unwrap() = true;
    let graph = history.pause.arm();
    let pair = journal.pause.arm();
    rig.report(-80, 80., 12.);
    let monitor = combined(&rig, history.clone(), journal.clone()).start();
    let mut reports = monitor.reports();
    timeout(Duration::from_secs(10), async {
        graph.ready.notified().await;
        pair.ready.notified().await;
        graph.resume.notify_one();
        // Once the drive loop stops, the sibling is still in flight.
        while reports.changed().await.is_ok() {}
    })
    .await
    .unwrap();
    pair.resume.notify_one();
    let refresh = interrupted(monitor).await;
    assert_eq!(refresh.dryer_status(), Some(DryerStatus::Idle));
    assert_eq!(refresh.unresolved_dryers().count(), 0);
    let pending = refresh.unresolved().collect::<Vec<_>>();
    assert_eq!(pending.len(), 1);
    let monitor = refresh.start();
    let report = settled(&mut monitor.reports()).await;
    assert_eq!(
        report.writes[&rig.target(Capability::Power).endpoint],
        Ok(WriteOutcome::Committed)
    );
    let owner = monitor.shutdown().await.unwrap();
    assert_eq!(owner.unresolved().count(), 0);
    assert_eq!(journal.attempts.lock().unwrap().len(), 1);
    let graph = history.inputs.lock().unwrap();
    assert_eq!(graph.len(), 1);
    assert_eq!(graph[0].id, pending[0].id());
    rig.peer.assert_no_commands();
}
