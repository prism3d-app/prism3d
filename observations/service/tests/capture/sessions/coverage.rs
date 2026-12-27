use super::*;

async fn retired(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let original = begin(&mut capture, &admin, &grant).await;
    let s = meter(1);
    capture.submit(&grant, input(1, 6)).await.unwrap();
    capture.retire(s, at(12)).await.unwrap();
    let record = Some(Session::print(job()));
    let old = capture
        .seal(&original, record, Outcome::Failed, at(12))
        .await;
    assert!(matches!(old, Err(ArchiveError::Conflict)));
    let closed = BindingScope {
        until: Some(at(12)),
        ..machine(1).scope
    };
    let pending = capture
        .provision(id(70), print(), at(5), &[closed], policy())
        .unwrap();
    let live = capture
        .seal(&pending, record, Outcome::Failed, at(12))
        .await;
    assert!(matches!(live, Err(ArchiveError::Conflict)));
    owner
        .activate(s.source, Some(s.generation), id(99))
        .await
        .unwrap();
    drop(capture);
    drop(owner);

    let owner = db.open().await.unwrap();
    let (fresh, _) = recorder(&owner).await;
    let retry = fresh
        .provision(id(70), print(), at(5), &[closed], policy())
        .unwrap();
    let sealed = fresh
        .seal(&retry, record, Outcome::Failed, at(12))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 6)]);
    assert_eq!(
        sealed.plan().gaps,
        [
            Gap {
                over: range(3, 5),
                reason: Loss::Interrupted
            },
            Gap {
                over: range(5, 12),
                reason: Loss::Interrupted
            },
        ]
    );
    reject_unverified_history(&fresh, closed).await;
}

async fn reject_unverified_history(recorder: &Recorder, scope: BindingScope) {
    let record = Some(Session::print(job()));
    let open = recorder.provision(id(70), print(), at(5), &[machine(1).scope], policy());
    assert!(matches!(open, Err(ArchiveError::Conflict)));
    for closed in [
        BindingScope {
            revision: id(404),
            ..scope
        },
        BindingScope {
            until: Some(at(11)),
            ..scope
        },
    ] {
        let token = recorder
            .provision(id(70), print(), at(5), &[closed], policy())
            .unwrap();
        let result = recorder.seal(&token, record, Outcome::Failed, at(12)).await;
        assert!(matches!(result, Err(ArchiveError::Conflict)));
    }
}

both!(
    retired,
    sqlite_seals_retired_generation,
    postgres_seals_retired_generation
);

#[tokio::test]
async fn new_binding_clips_the_prefix_without_losing_the_attempt() {
    let db = Database::Local(tempfile::tempdir().unwrap());
    let (_, mut capture, admin, _) = start(&db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::PreEvent), Sampling::Full),
        ((Phase::Print, Purpose::Archive), Sampling::Full),
    ]);
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let mut young = machine(1);
    young.scope.from = at(4);
    let grant = capture
        .register(meter(1), vec![young.clone()], Phase::Idle, at(4))
        .await
        .unwrap();
    capture.submit(&grant, input(1, 4)).await.unwrap();
    capture
        .transition(&grant, meter(1), Phase::Print, at(5))
        .await
        .unwrap();
    let token = capture
        .provision(id(70), print(), at(5), &[young.scope], policy())
        .unwrap();
    capture.submit(&grant, input(1, 6)).await.unwrap();
    let sealed = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(12))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 4), input(1, 6)]);
    assert_eq!(sealed.plan().frames[0].key.range, range(4, 12));
    assert_eq!(
        sealed.plan().gaps,
        [Gap {
            over: range(3, 4),
            reason: Loss::Interrupted
        }]
    );
}

#[tokio::test]
async fn selective_skips_are_scoped_to_the_prefix_and_attempt_even_after_later_skips() {
    for inside in [false, true] {
        let db = Database::Local(tempfile::tempdir().unwrap());
        let (_, mut capture, admin, grant) = start(&db).await;
        let mut edit = capture.policy().settings(&admin).await.unwrap();
        edit.configuration.workshop = Schedule::from([
            ((Phase::Idle, Purpose::PreEvent), Sampling::OnChange),
            ((Phase::Print, Purpose::PreEvent), Sampling::OnChange),
            ((Phase::Print, Purpose::Archive), Sampling::OnChange),
        ]);
        capture.apply(&admin, edit, at(1)).await.unwrap();
        capture.submit(&grant, input(1, 3)).await.unwrap();
        if inside {
            capture.submit(&grant, input(1, 4)).await.unwrap();
        }
        // The prefix is [3,5); this skip must not mask an earlier one.
        capture
            .transition(&grant, meter(1), Phase::Print, at(5))
            .await
            .unwrap();
        capture.submit(&grant, input(1, 5)).await.unwrap();
        let token = capture
            .provision(id(70), print(), at(5), &[machine(1).scope], policy())
            .unwrap();
        check_skips(&mut capture, &grant, &token, inside).await;
    }
}

async fn check_skips(
    capture: &mut Recorder,
    grant: &ProducerGrant,
    token: &Provisional,
    inside: bool,
) {
    let outage = |t| Observation {
        reading: Reading::Unavailable,
        ..input(1, t)
    };
    capture.submit(grant, outage(6)).await.unwrap();
    if inside {
        capture.submit(grant, outage(7)).await.unwrap();
    }
    capture.submit(grant, outage(10)).await.unwrap();
    capture.submit(grant, outage(11)).await.unwrap();
    let sealed = capture
        .seal(token, Some(Session::print(job())), Outcome::Failed, at(10))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 3), input(1, 5), outage(6)]);
    let gaps = &sealed.plan().gaps;
    assert_eq!(
        gaps.contains(&Gap {
            over: range(3, 5),
            reason: Loss::Sampled
        }),
        inside
    );
    assert_eq!(
        gaps.contains(&Gap {
            over: range(5, 10),
            reason: Loss::Sampled
        }),
        inside
    );
}
