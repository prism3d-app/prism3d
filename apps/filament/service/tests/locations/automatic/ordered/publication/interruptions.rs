use super::*;
use filament_service::place_climate::{DrainError, PlaceMonitor};
use prism3d_contracts::observations::measurements_v1::{
    MeasurementWriter, Observation, ProducerAccess, ProducerGrant, WriteError, WriteOutcome,
};

#[derive(Default)]
pub(super) struct History {
    pub(super) inputs: Mutex<Vec<Observation>>,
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

pub(super) fn combined(rig: &Rig, history: Arc<History>, journal: Arc<Journal>) -> PowerRefresh {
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

fn coordinated(rig: &Rig, refresh: PowerRefresh, journal: Arc<Journal>) -> PlaceMonitor {
    rig.server
        .sources
        .monitor(refresh, release::registration(), |access| Writer {
            owner: rig.observations.dryer_writer(access),
            journal,
        })
        .unwrap()
}

async fn second_dryer(rig: &Rig) {
    owner_sql!(
        &rig.db.pool,
        sqlx::query("insert into places(id,code,kind,name) values ($1,'PWR','dryer','Metered')")
            .bind(id::<Uuid>(42)),
        execute
    )
    .unwrap();
    let edit = BindingEdit {
        resource: Resource::Place(id(42)),
        capability: Capability::Power,
        expected: None,
        selection: Some(rig.target(Capability::Power)),
    };
    rig.owner
        .edit(&rig.devices, &rig.grant, &rig.caller.issue(true), edit)
        .await
        .unwrap();
    let url = rig.server.url.replace("/DRY", "/PWR");
    expect(workshop_client("admin").put(&url).json(&config()), 204).await;
    rig.backdate_setup().await;
}

#[tokio::test]
async fn a_failed_pair_does_not_blind_a_separate_timer_on_the_same_source() {
    let rig = Rig::new(false).await;
    let sensor = rig.bind(Capability::Temperature).await;
    second_dryer(&rig).await;
    let session = rig.manual_plan(-60).await;
    let journal = Arc::new(Journal::default());
    *journal.conflict.lock().unwrap() = true;
    rig.report(-80, 80., 12.);
    let mut monitor = coordinated(&rig, rig.refresh(), journal.clone());
    let running = monitor.running().unwrap();
    let mut reports = running.reports();
    let gap = DryerError::Writer(DryerWriteError::Conflict);
    assert_eq!(next(&mut reports).await.dryers, Some(DryerStatus::Gap(gap)));
    rig.wait(0, true).await;
    rig.only_plan(session, "active", None).await;
    rig.report(-40, 0., 13.);
    running.changed();
    assert_eq!(next(&mut reports).await.dryers, Some(DryerStatus::Gap(gap)));
    assert_eq!(monitor.retire().await, Err(DrainError::Gap));
    let plan = rig.only_plan(session, "active", Some(20.)).await;
    rig.finish_plan(&plan, rig.at(-20)).await;
    rig.only_plan(session, "recorded", Some(20.)).await;
    let witnesses = rig.witnesses().await;
    assert_eq!(witnesses.len(), 1);
    assert_eq!(witnesses[0].0, Uuid::from(sensor.revision));
    assert_eq!(witnesses[0].2, rig.at(-40).timestamp());
    let attempts = journal.attempts.lock().unwrap().clone();
    assert_eq!(attempts.len(), 1);
    assert_eq!(
        monitor
            .unresolved()
            .unwrap()
            .unresolved_dryers()
            .collect::<Vec<_>>(),
        attempts
    );
    let evidence = monitor.retire_after_review().await.unwrap();
    assert_eq!(evidence.source, release::registration());
    assert_eq!(evidence.cause, gap);
    assert_eq!(evidence.pairs, attempts);
    assert!(evidence.temperatures.is_empty() && evidence.history.is_empty());
    assert_eq!(monitor.retire().await, Err(DrainError::Gap));
    let mut replacement = rig.monitor();
    replacement.retire().await.unwrap();
    rig.peer.assert_no_commands();
}

#[tokio::test]
async fn an_interrupted_pair_restarts_with_its_exact_id_before_the_backlog() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    let journal = Arc::new(Journal::default());
    *journal.interrupt.lock().unwrap() = true;
    let barrier = journal.pause.arm();
    rig.report(-80, 80., 12.);
    let mut monitor = coordinated(&rig, rig.refresh(), journal.clone());
    let running = monitor.running().unwrap();
    let mut reports = running.reports();
    timeout(Duration::from_secs(10), barrier.ready.notified())
        .await
        .unwrap();
    reports.borrow_and_update();
    rig.report(-70, 60., 13.);
    running.changed();
    timeout(Duration::from_secs(10), reports.changed())
        .await
        .unwrap()
        .unwrap();
    {
        let stop = monitor.retire();
        tokio::pin!(stop);
        assert!(futures_util::poll!(stop.as_mut()).is_pending());
    }
    assert!(!monitor.retry());
    barrier.resume.notify_one();
    assert_eq!(monitor.retire().await, Err(DrainError::Unsettled));
    assert_eq!(
        monitor.retire_after_review().await.err(),
        Some(DrainError::Unsettled)
    );
    let refresh = monitor.unresolved().unwrap();
    assert_eq!(refresh.dryer_status(), REFUSED);
    let pending = refresh.unresolved_dryers().collect::<Vec<_>>();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0].observed_at(), rig.at(-80));
    assert_eq!(pending[1].observed_at(), rig.at(-70));
    assert!(monitor.retry());
    accepted(&mut monitor.running().unwrap().reports()).await;
    monitor.retire().await.unwrap();
    assert!(monitor.unresolved().is_none());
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
    let mut refresh = rig.refresh();
    refresh
        .capture(rig.target(Capability::Power).endpoint, |access| {
            Graph(access, history.clone())
        })
        .unwrap();
    let mut monitor = coordinated(&rig, refresh, journal.clone());
    let mut reports = monitor.running().unwrap().reports();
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
    assert_eq!(monitor.retire().await, Err(DrainError::Unsettled));
    let refresh = monitor.unresolved().unwrap();
    assert_eq!(refresh.dryer_status(), Some(DryerStatus::Idle));
    assert_eq!(refresh.unresolved_dryers().count(), 0);
    let pending = refresh.unresolved().collect::<Vec<_>>();
    assert_eq!(pending.len(), 1);
    assert!(monitor.retry());
    let report = settled(&mut monitor.running().unwrap().reports()).await;
    assert_eq!(
        report.writes[&rig.target(Capability::Power).endpoint],
        Ok(WriteOutcome::Committed)
    );
    monitor.retire().await.unwrap();
    assert!(monitor.unresolved().is_none());
    assert_eq!(journal.attempts.lock().unwrap().len(), 1);
    let graph = history.inputs.lock().unwrap();
    assert_eq!(graph.len(), 1);
    assert_eq!(graph[0].id, pending[0].id());
    rig.peer.assert_no_commands();
}
