use std::{
    pin::Pin,
    sync::atomic::Ordering,
    task::{Context, Poll},
    time::Duration,
};

use prism3d_contracts::{
    automations_v1::{Evidence, OutcomeOfDelivery, Problem, Rules},
    observations::{
        capture_v1::{Phase, PolicyError, Purpose, Sampling},
        measurements_v1::{Resource, WriteError},
    },
};
use prism3d_observations::capture::{Receipt, administration};
use tokio::time::timeout;

use super::fixture::{RULE, Workshop, at, consumer, id, observation, rule};

// A producer entered under the domain fence before a binding writer queued.
// Do not drive the send at all while waiting for unrelated durable receipts.
pub(super) async fn during_send(w: &Workshop, mut change: Pin<&mut impl Future>) {
    let publication = w.edits.try_read().unwrap();
    assert!(futures::poll!(&mut change).is_pending());
    timeout(Duration::from_secs(5), publish(w)).await.unwrap();
    drop(publication);
    assert!(futures::poll!(&mut change).is_pending());
}

async fn publish(w: &Workshop) {
    let mut notices = w.observations.subscribe();
    let mut other = consumer();
    other.scope.resource = Resource::Place(id(70).into());
    other.scope.revision = id(71).into();
    other.scope.series.device = id(72).into();
    other.requirements.clear();
    let series = other.scope.series;
    let producer = w
        .recorder
        .try_lock()
        .unwrap()
        .register(series, vec![other], Phase::Idle, at(0))
        .await
        .unwrap();
    let settings = administration(w.recorder.clone());
    let original = settings.inspect(&w.other, None).await.unwrap().settings;
    let mut edit = original.clone();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::Detector), Sampling::Off);
    assert_eq!(
        settings.save(&w.other, edit).await,
        Err(PolicyError::Conflict)
    );
    assert_eq!(
        settings.inspect(&w.other, None).await.unwrap().settings,
        original
    );
    let mut recorder = w.recorder.try_lock().unwrap();
    assert_eq!(
        recorder.submit(&w.producer, observation(2, None)).await,
        Err(WriteError::Unavailable)
    );
    for t in 2..=4 {
        let mut input = observation(t, Some(42.));
        input.series = series;
        assert_eq!(
            recorder.submit(&producer, input).await,
            Ok(Receipt::Committed)
        );
        assert_eq!(notices.try_recv(), Ok(series));
    }
}

pub(super) fn during_settlement(w: &Workshop, cx: &mut Context<'_>) {
    let mut recorder = w.recorder.try_lock().unwrap();
    let retry = recorder.submit(&w.producer, observation(2, None));
    tokio::pin!(retry);
    assert_eq!(retry.poll(cx), Poll::Ready(Err(WriteError::Unavailable)));
}

pub(super) async fn disable_capture(w: &Workshop) {
    let settings = administration(w.recorder.clone());
    let mut edit = settings.inspect(&w.other, None).await.unwrap().settings;
    let detector = (Phase::Idle, Purpose::Detector);
    edit.configuration.workshop.insert(detector, Sampling::Off);
    let revision = settings.save(&w.other, edit).await.unwrap();
    let saved = settings.inspect(&w.other, None).await.unwrap().settings;
    assert_eq!(saved.revision, revision);
    assert_eq!(saved.configuration.workshop[&detector], Sampling::Off);
}

#[tokio::test]
async fn a_timed_out_delivery_releases_the_window_for_the_original_queued_outage() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.mail.pause.store(true, Ordering::SeqCst);
    w.sample(1, Some(72.)).await;
    let send = owner.reconcile();
    tokio::pin!(send);
    tokio::select! {
        result = &mut send => panic!("no attempt: {result:?}"),
        () = w.mail.started.notified() => (),
    }
    tokio::time::pause();
    test_support::without_auto_advance(async {
        // A queued edit withdrawn by the operator must leave no stale writer.
        {
            let replace = w.replace();
            tokio::pin!(replace);
            during_send(&w, replace.as_mut()).await;
        }
        // Tokio rounds the five-second deadline up to its next tick.
        tokio::time::advance(Duration::from_millis(5_001)).await;
        assert_eq!(send.await, Ok(None));
    })
    .await
    .unwrap();
    tokio::time::resume();
    w.mail.pause.store(false, Ordering::SeqCst);
    w.sample(2, None).await;
    w.sample(3, Some(61.)).await;
    owner.reconcile().await.unwrap();
    let runs = owner.history(&w.admin, RULE).await.unwrap();
    assert_eq!(runs.len(), 3);
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    assert_eq!(runs[1].evaluation.fact.at, at(2));
    assert_eq!(runs[1].evaluation.fact.evidence, Evidence::Unknown);
    assert_eq!(
        runs[2].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact, runs[2].evaluation.fact]);
}

#[tokio::test]
async fn cancelling_a_stalled_send_unblocks_a_queued_rebind_without_transferring_the_backlog() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.mail.pause.store(true, Ordering::SeqCst);
    w.sample(1, Some(72.)).await;
    let mut send = Box::pin(owner.reconcile());
    tokio::select! {
        result = &mut send => panic!("no attempt: {result:?}"),
        () = w.mail.started.notified() => (),
    }
    let replace = w.replace();
    tokio::pin!(replace);
    during_send(&w, replace.as_mut()).await;
    drop(send);
    let next = timeout(Duration::from_secs(5), replace).await.unwrap();
    {
        let mut recorder = w.recorder.try_lock().unwrap();
        assert_eq!(
            recorder.submit(&w.producer, observation(2, None)).await,
            Err(WriteError::Forbidden)
        );
        assert_eq!(
            recorder.submit(&next, observation(5, Some(75.))).await,
            Ok(Receipt::Committed)
        );
    }
    w.mail.pause.store(false, Ordering::SeqCst);
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    let runs = owner.history(&w.admin, RULE).await.unwrap();
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}
