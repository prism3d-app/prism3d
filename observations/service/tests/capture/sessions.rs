use super::*;
mod coverage;
mod live;
mod retention;
use prism3d_contracts::machines::{
    dispatch_v1::MachineBinding,
    print_records_v1::{RecordedPrint, RecordingThreshold},
};
use prism3d_observations::{
    GraphExpiry,
    archive::{ArchiveError, Attempt, Chunk, Gap, GapReason as Loss, Outcome, Session},
    capture::{ArchivePolicy, Provisional, Sealed},
};

fn job() -> RecordedPrint {
    RecordedPrint {
        print: id(50),
        target: MachineBinding {
            machine: id(1),
            revision: id(51),
        },
        threshold: RecordingThreshold::FirstFlow,
        recorded_at: at(9),
    }
}

fn print() -> Attempt {
    Attempt::Print {
        job: job().print,
        target: job().target,
    }
}

fn policy() -> ArchivePolicy {
    ArchivePolicy {
        location: id(71),
        outcomes: [Outcome::Failed, Outcome::Interrupted].into(),
        pre_event: Some(chrono::TimeDelta::seconds(2)),
        retention: None,
        max_records: NonZeroU32::new(128).unwrap(),
    }
}

fn rows(sealed: &Sealed) -> Vec<Observation> {
    assert_eq!(sealed.plan().frames.len(), sealed.chunks().len());
    sealed
        .plan()
        .frames
        .iter()
        .zip(sealed.chunks())
        .flat_map(|(frame, chunk)| {
            assert_eq!(*frame, chunk.frame());
            Chunk::decode(frame.key, frame.content, chunk.bytes()).unwrap()
        })
        .collect()
}

async fn begin(capture: &mut Recorder, admin: &Caller, grant: &ProducerGrant) -> Provisional {
    let mut edit = capture.policy().settings(admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::PreEvent), Sampling::Full),
        ((Phase::Preparation, Purpose::Archive), Sampling::Full),
        ((Phase::Print, Purpose::Archive), Sampling::Full),
        ((Phase::Print, Purpose::PreEvent), Sampling::Full),
        ((Phase::Pause, Purpose::History), Sampling::Full),
    ]);
    capture.apply(admin, edit, at(1)).await.unwrap();
    for t in 2..=4 {
        assert_eq!(
            capture.submit(grant, input(1, t)).await,
            Ok(Receipt::Transient)
        );
    }
    capture
        .transition(grant, meter(1), Phase::Preparation, at(5))
        .await
        .unwrap();
    capture
        .provision(id(70), print(), at(5), &[machine(1).scope], policy())
        .unwrap()
}

async fn warmup(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let provisional = begin(&mut capture, &admin, &grant).await;
    let warm = input(1, 6);
    capture.submit(&grant, warm).await.unwrap();
    capture
        .transition(&grant, meter(1), Phase::Print, at(7))
        .await
        .unwrap();
    let outage = Observation {
        reading: Reading::Unavailable,
        ..input(1, 8)
    };
    capture.submit(&grant, outage).await.unwrap();
    assert_eq!(capture.submit(&grant, warm).await, Ok(Receipt::Duplicate));
    capture.submit(&grant, input(1, 9)).await.unwrap();
    capture
        .transition(&grant, meter(1), Phase::Pause, at(10))
        .await
        .unwrap();
    capture.submit(&grant, input(1, 11)).await.unwrap();
    capture
        .transition(&grant, meter(1), Phase::Print, at(12))
        .await
        .unwrap();
    capture.submit(&grant, input(1, 13)).await.unwrap();
    owner
        .expire_graph(machine(1).scope.into(), GraphExpiry::Clear)
        .await
        .unwrap();

    let sealed = qualified(&capture, &provisional).await;
    assert_eq!(sealed.plan().expires_at, None);
    assert_eq!(
        rows(&sealed),
        [
            input(1, 3),
            input(1, 4),
            warm,
            outage,
            input(1, 9),
            input(1, 13)
        ]
    );
    assert_eq!(
        db.count("select count(*) from observation_archives").await,
        0
    );
}

async fn qualified(capture: &Recorder, provisional: &Provisional) -> Sealed {
    assert!(
        capture
            .seal(provisional, None, Outcome::Failed, at(14))
            .await
            .unwrap()
            .is_none()
    );
    let record = Session::print(job());
    assert!(
        capture
            .seal(provisional, Some(record), Outcome::Succeeded, at(14))
            .await
            .unwrap()
            .is_none()
    );
    let sealed = capture
        .seal(provisional, Some(record), Outcome::Failed, at(14))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sealed.plan().session, record);
    assert_eq!(
        sealed.plan().gaps,
        [Gap {
            over: range(10, 12),
            reason: Loss::Disabled
        }]
    );
    sealed
}

both!(
    warmup,
    sqlite_selects_qualified_print,
    postgres_selects_qualified_print
);

async fn identity(db: &Database) {
    let (_, mut capture, admin, grant) = start(db).await;
    let token = begin(&mut capture, &admin, &grant).await;
    capture.submit(&grant, input(1, 6)).await.unwrap();
    let wrong_job = RecordedPrint {
        print: id(99),
        ..job()
    };
    let rebound = RecordedPrint {
        target: MachineBinding {
            revision: id(99),
            ..job().target
        },
        ..job()
    };
    for record in [wrong_job, rebound] {
        let result = capture
            .seal(
                &token,
                Some(Session::print(record)),
                Outcome::Failed,
                at(12),
            )
            .await;
        assert!(matches!(result, Err(ArchiveError::Conflict)));
    }
    let unqualified = RecordedPrint {
        threshold: RecordingThreshold::Completion,
        ..job()
    };
    let result = capture
        .seal(
            &token,
            Some(Session::print(unqualified)),
            Outcome::Failed,
            at(12),
        )
        .await;
    assert!(matches!(result, Err(ArchiveError::Invalid)));
    capture
        .register(meter(1), vec![machine(1)], Phase::Print, at(10))
        .await
        .unwrap();
    let result = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(12))
        .await;
    assert!(matches!(result, Err(ArchiveError::Conflict)));
}

both!(
    identity,
    sqlite_rejects_retargeting,
    postgres_rejects_retargeting
);

async fn restart_selection(db: &Database) {
    let (owner, mut capture, admin, grant) = start(db).await;
    let token = begin(&mut capture, &admin, &grant).await;
    capture.submit(&grant, input(1, 6)).await.unwrap();
    let (mut fresh, _) = recorder(&owner).await;
    let producer = fresh
        .register(meter(1), vec![machine(1)], Phase::Print, at(10))
        .await
        .unwrap();
    let record = Some(Session::print(job()));
    let stale = capture
        .seal(&token, record, Outcome::Interrupted, at(12))
        .await;
    assert!(matches!(stale, Err(ArchiveError::Conflict)));
    drop(capture);
    fresh.submit(&producer, input(1, 11)).await.unwrap();
    let retry = fresh
        .provision(id(70), print(), at(5), &[machine(1).scope], policy())
        .unwrap();
    let sealed = fresh
        .seal(&retry, record, Outcome::Interrupted, at(12))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 6), input(1, 11)]);
    assert_eq!(
        sealed.plan().gaps,
        [
            Gap {
                over: range(3, 5),
                reason: Loss::Interrupted
            },
            Gap {
                over: range(5, 10),
                reason: Loss::Interrupted
            },
        ]
    );
    db.change("delete from observations where position = 1")
        .await;
    let missing = fresh
        .seal(&retry, record, Outcome::Interrupted, at(12))
        .await;
    assert!(matches!(missing, Err(ArchiveError::Conflict)));
}

both!(
    restart_selection,
    sqlite_selection_after_restart,
    postgres_selection_after_restart
);

async fn dryer(db: &Database) {
    let owner = db.open().await.unwrap();
    let s = meter(3);
    owner.activate(s.source, None, s.generation).await.unwrap();
    let (mut capture, admin) = recorder(&owner).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration
        .workshop
        .insert((Phase::Idle, Purpose::Archive), Sampling::OnChange);
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let place = id(81);
    let mut consumer = machine(3);
    consumer.scope.resource = Resource::Place(place);
    let scope = consumer.scope;
    let grant = capture
        .register(s, vec![consumer], Phase::Idle, at(2))
        .await
        .unwrap();
    let policy = ArchivePolicy {
        pre_event: None,
        retention: Some(chrono::TimeDelta::seconds(60)),
        outcomes: [Outcome::Succeeded].into(),
        ..policy()
    };
    let attempt = Attempt::Drying {
        session: id(82),
        place,
    };
    let token = capture
        .provision(id(83), attempt, at(2), &[scope], policy)
        .unwrap();
    for t in [3, 4] {
        capture.submit(&grant, input(3, t)).await.unwrap();
    }
    let outage = Observation {
        reading: Reading::Unavailable,
        ..input(3, 3604)
    };
    capture.submit(&grant, outage).await.unwrap();
    let session = Session::drying(id(82), place);
    let sealed = capture
        .seal(&token, Some(session), Outcome::Succeeded, at(4000))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(3, 3), outage]);
    assert_eq!(sealed.plan().expires_at, Some(at(4060)));
    assert_eq!(sealed.plan().session, session);
    assert_eq!(sealed.plan().frames.len(), 2);
    assert_eq!(
        sealed.plan().gaps,
        [Gap {
            over: range(2, 4000),
            reason: Loss::Sampled
        }]
    );
}

both!(dryer, sqlite_drying_coverage, postgres_drying_coverage);

async fn precision(db: &Database) {
    let (_, mut capture, admin, grant) = start(db).await;
    let _opened = begin(&mut capture, &admin, &grant).await;
    let policy = ArchivePolicy {
        pre_event: None,
        ..policy()
    };
    let token = capture
        .provision(id(75), print(), at(5), &[machine(1).scope], policy)
        .unwrap();
    let reading = Observation {
        observed_at: DateTime::from_timestamp(6, 123_456_789).unwrap(),
        reading: Reading::Available {
            value: Finite::new(f64::from_bits(1)).unwrap(),
            target: Finite::new(-0.0),
            quality: Quality::Estimated,
        },
        ..input(1, 6)
    };
    capture.submit(&grant, reading).await.unwrap();
    let negative = Observation {
        reading: Reading::Available {
            value: Finite::new(-0.0).unwrap(),
            target: Finite::new(0.0),
            quality: Quality::Measured,
        },
        ..input(1, 7)
    };
    capture.submit(&grant, negative).await.unwrap();
    check_sign_retries(&mut capture, &grant, negative).await;
    let sealed = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(11))
        .await
        .unwrap()
        .unwrap();
    let decoded = rows(&sealed);
    assert_eq!(decoded, [reading, negative]);
    check_bits(&decoded);
    db.change("update observations set zero_signs = null where observed_seconds = 7")
        .await;
    let unknown = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(11))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&unknown), [reading]);
    assert_eq!(
        unknown.plan().gaps,
        [Gap {
            over: TimeRange::new(at(7), DateTime::from_timestamp(7, 1).unwrap()).unwrap(),
            reason: Loss::Interrupted,
        }]
    );
}

async fn check_sign_retries(capture: &mut Recorder, grant: &ProducerGrant, original: Observation) {
    assert_eq!(
        capture.submit(grant, original).await,
        Ok(Receipt::Duplicate)
    );
    for (value, target) in [(0.0, 0.0), (-0.0, -0.0)] {
        let changed = Observation {
            reading: Reading::Available {
                value: Finite::new(value).unwrap(),
                target: Finite::new(target),
                quality: Quality::Measured,
            },
            ..original
        };
        assert_eq!(
            capture.submit(grant, changed).await,
            Err(WriteError::Conflict)
        );
    }
}

fn check_bits(decoded: &[Observation]) {
    let Reading::Available {
        target: Some(target),
        ..
    } = decoded[0].reading
    else {
        panic!("missing target")
    };
    assert_eq!(target.get().to_bits(), (-0.0_f64).to_bits());
    let Reading::Available {
        value,
        target: Some(target),
        ..
    } = decoded[1].reading
    else {
        panic!("missing second reading")
    };
    assert_eq!(value.get().to_bits(), (-0.0_f64).to_bits());
    assert_eq!(target.get().to_bits(), 0.0_f64.to_bits());
}

both!(
    precision,
    sqlite_archive_precision,
    postgres_archive_precision
);

async fn bounds(db: &Database) {
    let (_, mut capture, admin, grant) = start(db).await;
    let _opened = begin(&mut capture, &admin, &grant).await;
    let budget = ArchivePolicy {
        pre_event: Some(chrono::TimeDelta::seconds(3)),
        max_records: NonZeroU32::new(4).unwrap(),
        ..policy()
    };
    let token = capture
        .provision(id(84), print(), at(5), &[machine(1).scope], budget)
        .unwrap();
    for t in [6, 10, 8] {
        capture.submit(&grant, input(1, t)).await.unwrap();
    }
    let sealed = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(14))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        rows(&sealed),
        [input(1, 3), input(1, 4), input(1, 6), input(1, 10)]
    );
    assert_eq!(
        sealed.plan().gaps,
        [
            Gap {
                reason: Loss::Capacity,
                over: range(2, 5)
            },
            Gap {
                reason: Loss::Capacity,
                over: range(5, 14)
            },
        ]
    );
}

both!(bounds, sqlite_marks_both_limits, postgres_marks_both_limits);

async fn shared_series(db: &Database) {
    let (_, mut capture, admin, grant) = start(db).await;
    let mut edit = capture.policy().settings(&admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::PreEvent), Sampling::Full),
        ((Phase::Print, Purpose::Archive), Sampling::Full),
    ]);
    let mut second = machine(1);
    second.scope.series = meter(2);
    edit.configuration.series.insert(
        meter(2),
        Schedule::from([
            ((Phase::Print, Purpose::Archive), Sampling::Off),
            ((Phase::Print, Purpose::Detector), Sampling::Full),
        ]),
    );
    capture.apply(&admin, edit, at(1)).await.unwrap();
    let other = capture
        .register(meter(2), vec![second.clone()], Phase::Idle, at(1))
        .await
        .unwrap();
    for (n, producer) in [(1, &grant), (2, &other)] {
        capture.submit(producer, input(n, 3)).await.unwrap();
        capture
            .transition(producer, meter(n), Phase::Print, at(5))
            .await
            .unwrap();
    }
    let scopes = [machine(1).scope, second.scope];
    let token = capture
        .provision(id(84), print(), at(5), &scopes, policy())
        .unwrap();
    capture.submit(&grant, input(1, 6)).await.unwrap();
    capture.submit(&other, input(2, 6)).await.unwrap();
    let sealed = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(12))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 3), input(1, 6)]);
    assert_eq!(
        sealed.plan().gaps,
        [Gap {
            over: range(5, 12),
            reason: Loss::Disabled
        }]
    );
}

both!(
    shared_series,
    sqlite_skips_off_channel,
    postgres_skips_off_channel
);

#[tokio::test]
async fn selection_refuses_ambiguous_channels_and_invalid_prefix_limits() {
    let db = Database::Local(tempfile::tempdir().unwrap());
    let (_, mut capture, admin, grant) = start(&db).await;
    let _opened = begin(&mut capture, &admin, &grant).await;
    let scope = machine(1).scope;
    for scopes in [vec![], vec![scope, scope], vec![machine(2).scope]] {
        let selected = capture.provision(id(84), print(), at(5), &scopes, policy());
        assert!(matches!(selected, Err(ArchiveError::Invalid)));
    }
    for seconds in [0, 3601] {
        let policy = ArchivePolicy {
            pre_event: Some(chrono::TimeDelta::seconds(seconds)),
            ..policy()
        };
        let selected = capture.provision(id(84), print(), at(5), &[scope], policy);
        assert!(matches!(selected, Err(ArchiveError::Invalid)));
    }
    for seconds in [0, -1] {
        let policy = ArchivePolicy {
            retention: Some(chrono::TimeDelta::seconds(seconds)),
            ..policy()
        };
        let selected = capture.provision(id(84), print(), at(5), &[scope], policy);
        assert!(matches!(selected, Err(ArchiveError::Invalid)));
    }
    let overflow = ArchivePolicy {
        retention: Some(chrono::TimeDelta::MAX),
        ..policy()
    };
    let token = capture
        .provision(id(84), print(), at(5), &[scope], overflow)
        .unwrap();
    assert!(matches!(
        capture
            .seal(&token, Some(Session::print(job())), Outcome::Failed, at(14))
            .await,
        Err(ArchiveError::Invalid)
    ));
    let too_small = ArchivePolicy {
        max_records: NonZeroU32::MIN,
        ..policy()
    };
    let token = capture.provision(id(84), print(), at(5), &[scope], too_small);
    assert!(matches!(token, Err(ArchiveError::Invalid)));
}

#[tokio::test]
async fn no_archival_receipt_means_no_archive_even_with_a_prefix() {
    let db = Database::Local(tempfile::tempdir().unwrap());
    let (_, mut capture, admin, grant) = start(&db).await;
    let token = begin(&mut capture, &admin, &grant).await;
    capture
        .transition(&grant, meter(1), Phase::Pause, at(6))
        .await
        .unwrap();
    capture.submit(&grant, input(1, 7)).await.unwrap();
    let result = capture
        .seal(&token, Some(Session::print(job())), Outcome::Failed, at(10))
        .await
        .unwrap();
    assert!(result.is_none());
}

#[tokio::test]
async fn external_completion_uses_real_job_identity_and_preserves_late_delivery_order() {
    let db = Database::Local(tempfile::tempdir().unwrap());
    let (_, mut capture, admin, grant) = start(&db).await;
    let _opened = begin(&mut capture, &admin, &grant).await;
    let settings = ArchivePolicy {
        pre_event: None,
        outcomes: [Outcome::Succeeded].into(),
        ..policy()
    };
    let token = capture
        .provision(id(85), print(), at(5), &[machine(1).scope], settings)
        .unwrap();
    for t in [6, 605, 7, 700] {
        capture.submit(&grant, input(1, t)).await.unwrap();
    }
    let external = Session::print(RecordedPrint {
        recorded_at: at(700),
        threshold: RecordingThreshold::Completion,
        ..job()
    });
    let sealed = capture
        .seal(&token, Some(external), Outcome::Succeeded, at(700))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rows(&sealed), [input(1, 6), input(1, 605), input(1, 7)]);
    let (plan, chunks) = sealed.into_parts();
    assert_eq!(chunks.len(), 3);
    assert_eq!(plan.session, external);
    assert!(plan.gaps.is_empty());
    assert_eq!(plan.frames[0].key.range, range(5, 605));
    assert_eq!(plan.frames[1].key.range, range(605, 700));
    assert_eq!(plan.frames[2].key.range, range(5, 605));
}
