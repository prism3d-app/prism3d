//! The release adapter, not a fabricated tail or capture verdict.

mod common;
#[path = "automation_readings/contention.rs"]
mod contention;
#[path = "automation_readings/editor.rs"]
mod editor;
#[path = "automation_readings/fixture.rs"]
mod fixture;

use std::{sync::atomic::Ordering, time::Duration};

use fixture::{RULE, Workshop, at, consumer, id, rule, scope};
use prism3d::permissions;
use prism3d_contracts::{
    automations_v1::{
        Decision, Error, Evidence, FactId, OutcomeOfDelivery, Problem, RuleId, Rules, Skip,
    },
    observations::capture_v1::{Phase, Required, Sampling},
    snapshots_v1::History,
};

#[tokio::test]
async fn activation_skips_the_retained_prefix_and_restart_continues_across_pages_without_hints() {
    let w = Workshop::new().await;
    w.sample(1, Some(80.)).await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(65)).await.unwrap();
    assert_eq!(owner.preview(&w.other, RULE).await.unwrap(), []);
    for t in 2..=67 {
        w.sample(t, Some(51.)).await;
    }
    let page = owner.preview(&w.other, RULE).await.unwrap();
    assert_eq!(page.len(), 64);
    assert_eq!(page[0].fact.at, at(2));
    assert_eq!(page[63].decision, Decision::Skip(Skip::Waiting));
    assert_eq!(owner.reconcile().await, Ok(Some(at(67))));
    assert_eq!(w.sent(), []);
    drop(owner);
    // Reapplying the same schedule advances the settings revision, not
    // the continuity token of an uninterrupted detector registration.
    w.policy(Sampling::Full, at(68)).await;
    // Recreate the Host audience, domain registration, verifier and owner.
    // Only the recorder and the committed journals span the restart.
    let again = w.open().await;
    let page = again.preview(&w.admin, RULE).await.unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[1].since, Some(at(2)));
    assert_eq!(page[1].decision, Decision::Notify);
    assert_eq!(w.sent(), []);
    assert_eq!(again.reconcile().await, Ok(None));
    assert_eq!(again.reconcile().await, Ok(None));
    let runs = again.history(&w.admin, RULE).await.unwrap();
    assert_eq!(runs.len(), 64);
    assert_eq!(runs[63].evaluation.fact.id, FactId(id(1067)));
    assert_eq!(runs[63].evaluation.fact.evidence, Evidence::Measured(51.));
    assert_eq!(w.sent(), [runs[63].evaluation.fact]);
}

#[tokio::test]
async fn missed_notices_recover_at_startup_and_periodically_without_a_browser() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.sample(1, Some(60.)).await;
    let (_silent, hints) = tokio::sync::watch::channel(());
    let mut run = Box::pin(owner.run(hints));
    let wait = async |run: &mut std::pin::Pin<Box<_>>| {
        tokio::select! {
            result = run => panic!("worker ended: {result:?}"),
            () = w.mail.started.notified() => (),
            () = tokio::time::sleep(Duration::from_secs(15)) => panic!("no delivery"),
        }
    };
    wait(&mut run).await;
    // Wait for settlement on the binding, not the now independent recorder.
    tokio::select! {
        result = &mut run => panic!("worker ended: {result:?}"),
        guard = w.edits.write() => drop(guard),
    }
    w.sample(2, None).await;
    w.sample(3, Some(71.)).await;
    tokio::time::pause();
    test_support::without_auto_advance(async {
        // Include the tick to which Tokio rounds the periodic deadline.
        tokio::time::advance(Duration::from_millis(2_001)).await;
        wait(&mut run).await;
    })
    .await
    .unwrap();
    tokio::time::resume();
    assert_eq!(
        w.sent().iter().map(|f| f.at).collect::<Vec<_>>(),
        [at(1), at(3)]
    );
}

#[tokio::test]
async fn an_edit_in_progress_is_an_outage_not_an_empty_page_or_permission_to_send() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(5)).await.unwrap();
    w.sample(1, Some(60.)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(6))));
    w.sample(6, Some(62.)).await;
    let edit = w.edits.write().await;
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Unavailable.into())
    );
    owner.reconcile().await.unwrap();
    let status = owner.list(&w.admin).await.unwrap()[0];
    assert_eq!(status.problem, Some(Problem::Unavailable));
    assert_eq!(status.deadline, Some(at(6)));
    assert_eq!(w.sent(), []);
    drop(edit);
    let recorder = w.recorder.lock().await;
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Unavailable.into())
    );
    owner.reconcile().await.unwrap();
    assert_eq!(owner.list(&w.admin).await.unwrap()[0].deadline, Some(at(6)));
    assert_eq!(w.sent(), []);
    drop(recorder);
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(owner.list(&w.admin).await.unwrap()[0].problem, None);
    assert_eq!(w.sent()[0].id, FactId(id(1006)));
}

#[tokio::test]
async fn a_stalled_send_fences_its_binding_and_policy_but_not_unrelated_publication() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.mail.pause.store(true, Ordering::SeqCst);
    w.sample(1, Some(55.)).await;
    let send = owner.reconcile();
    tokio::pin!(send);
    tokio::select! {
        result = &mut send => panic!("no attempt: {result:?}"),
        () = w.mail.started.notified() => (),
    }
    // A live SQL guard here would block even an unrelated SQLite writer.
    w.inventory.begin().await.unwrap().rollback().await.unwrap();
    assert!(w.edits.try_write().is_err());
    let detach = w.detach();
    tokio::pin!(detach);
    contention::during_send(&w, detach.as_mut()).await;
    // A notification alone can race a ready settlement. Hold the actual
    // Automations writer until the send has returned and both leases are
    // observably still held by the blocked commit.
    let writer = w.block_settlement().await;
    w.mail.resume.notify_one();
    tokio::select! {
        result = &mut send => panic!("skipped settlement: {result:?}"),
        () = w.mail.returned.notified() => (),
    }
    assert!(futures::poll!(&mut send).is_pending());
    assert!(futures::poll!(&mut detach).is_pending());
    std::future::poll_fn(|cx| {
        contention::during_settlement(&w, cx);
        std::task::Poll::Ready(())
    })
    .await;
    writer.release().await;
    let result = std::future::poll_fn(|cx| {
        contention::during_settlement(&w, cx);
        assert!(detach.as_mut().poll(cx).is_pending());
        send.as_mut().poll(cx)
    })
    .await;
    assert_eq!(result, Ok(None));
    w.sample(2, None).await;
    contention::disable_capture(&w).await;
    detach.await;
    let runs = owner.history(&w.admin, RULE).await.unwrap();
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Delivered
    );
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Missing.into())
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

#[tokio::test]
async fn cancelling_delivery_releases_the_fences_without_retrying_a_durable_attempt() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.mail.pause.store(true, Ordering::SeqCst);
    w.sample(1, Some(72.)).await;
    tokio::select! {
        result = owner.reconcile() => panic!("no attempt: {result:?}"),
        () = w.mail.started.notified() => (),
    }
    drop(owner);
    assert!(w.edits.try_write().is_ok());
    assert!(w.recorder.try_lock().is_ok());
    w.mail.pause.store(false, Ordering::SeqCst);
    let again = w.open().await;
    again.reconcile().await.unwrap();
    let runs = again.history(&w.admin, RULE).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0].delivery.unwrap().outcome,
        OutcomeOfDelivery::Uncertain
    );
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

#[tokio::test]
async fn stale_binding_cannot_disclose_pending_evidence_or_notify_after_same_meter_rebind() {
    use prism3d_contracts::automations_v1::{Binding, Trigger};
    let mut w = Workshop::new().await;
    let owner = w.open().await;
    let saved = owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.sample(1, Some(98.)).await;
    w.rebind().await;
    w.sample(3, Some(67.)).await;
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Missing.into())
    );
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(owner.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(w.sent(), []);

    let mut replacement = rule(0);
    let Trigger::Reading { binding, .. } = &mut replacement.trigger else {
        unreachable!()
    };
    *binding = Binding(id(52));
    owner
        .save(&w.admin, RULE, Some(saved.revision), replacement)
        .await
        .unwrap();
    assert_eq!(owner.preview(&w.admin, RULE).await.unwrap(), []);
    w.sample(4, Some(61.)).await;
    owner.reconcile().await.unwrap();
    let runs = owner.history(&w.other, RULE).await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].evaluation.fact.id, FactId(id(1004)));
    assert_eq!(w.sent(), [runs[0].evaluation.fact]);
}

#[tokio::test]
async fn a_different_admin_cannot_inherit_a_revoked_background_grant() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    w.sample(1, Some(63.)).await;
    permissions::change(
        &w.people,
        &w.other_headers,
        w.enabler,
        0,
        permissions::Grant::Suspended,
    )
    .await
    .unwrap();
    assert_eq!(owner.preview(&w.admin, RULE).await, Err(Error::Forbidden));
    assert_eq!(owner.history(&w.admin, RULE).await, Err(Error::Forbidden));
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Revoked)
    );
    assert_eq!(owner.history(&w.other, RULE).await.unwrap(), []);
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn a_different_rule_detail_interval_generation_or_restore_cannot_supply_the_input() {
    let w = Workshop::new().await;
    let other = History {
        installation: id(1).into(),
        timeline: id(91).into(),
    };
    let stale = w.open_in(other).await;
    assert_eq!(
        stale.save(&w.admin, RULE, None, rule(0)).await,
        Err(Problem::Gap.into())
    );
    drop(stale);
    let owner = w.open().await;
    assert_eq!(
        owner.save(&w.admin, RuleId(id(97)), None, rule(0)).await,
        Err(Problem::Missing.into())
    );
    let mut coarse = consumer();
    coarse.requirements[0].detail = Required::EveryChange;
    let mut interval = consumer();
    interval.scope.from = at(1);
    for registrations in [vec![coarse], vec![interval], vec![consumer(), consumer()]] {
        w.recorder
            .lock()
            .await
            .register(scope().series, registrations, Phase::Idle, at(1))
            .await
            .unwrap();
        assert_eq!(
            owner.save(&w.admin, RULE, None, rule(0)).await,
            Err(Problem::Missing.into())
        );
    }
    w.recorder
        .lock()
        .await
        .register(scope().series, vec![consumer()], Phase::Idle, at(2))
        .await
        .unwrap();
    owner.save(&w.admin, RULE, None, rule(0)).await.unwrap();
    let series = scope().series;
    {
        let _edit = w.edits.write().await;
        w.observations
            .activate(series.source, Some(series.generation), id(101).into())
            .await
            .unwrap();
    }
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Missing.into())
    );
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
}

#[tokio::test]
async fn capture_refusals_do_not_turn_recording_on_or_backfill_the_break() {
    let w = Workshop::new().await;
    let owner = w.open().await;
    owner.save(&w.admin, RULE, None, rule(5)).await.unwrap();
    w.sample(1, Some(90.)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(6))));
    for (second, mode, problem) in [
        (2, Sampling::Off, Problem::CaptureDisabled),
        (3, Sampling::OnChange, Problem::Insufficient),
        (4, Sampling::Full, Problem::Gap),
    ] {
        w.policy(mode, at(second)).await;
        assert_eq!(owner.preview(&w.admin, RULE).await, Err(problem.into()));
        let recorder = w.recorder.lock().await;
        let settings = recorder.policy().settings(&w.admin).await.unwrap();
        assert_eq!(
            settings.configuration.workshop[&(
                Phase::Idle,
                prism3d_contracts::observations::capture_v1::Purpose::Detector
            )],
            mode
        );
    }
    w.sample(6, Some(76.)).await;
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(
        owner.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(w.sent(), []);
}

#[tokio::test]
async fn reregistration_cannot_hide_an_interruption_between_worker_passes() {
    let mut w = Workshop::new().await;
    let owner = w.open().await;
    let saved = owner.save(&w.admin, RULE, None, rule(5)).await.unwrap();
    w.sample(1, Some(90.)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(6))));
    w.policy(Sampling::OnChange, at(2)).await;
    w.policy(Sampling::Full, at(3)).await;
    w.producer = w
        .recorder
        .lock()
        .await
        .register(scope().series, vec![consumer()], Phase::Idle, at(4))
        .await
        .unwrap();
    w.sample(6, Some(70.)).await;
    assert_eq!(
        owner.preview(&w.admin, RULE).await,
        Err(Problem::Gap.into())
    );
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(
        owner.list(&w.admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    assert_eq!(w.sent(), []);
    owner
        .save(&w.admin, RULE, Some(saved.revision), rule(0))
        .await
        .unwrap();
    assert_eq!(owner.preview(&w.admin, RULE).await.unwrap(), []);
    w.sample(7, Some(73.)).await;
    owner.reconcile().await.unwrap();
    assert_eq!(w.sent()[0].id, FactId(id(1007)));
}
