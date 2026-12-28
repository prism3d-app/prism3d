use super::*;

#[tokio::test]
async fn silence_after_notification_survives_restart_even_without_a_pending_deadline() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, rule(watts(0)))
            .await
            .unwrap();
        site.sample(1, Some(80.0)).await;
        assert_eq!(owner.reconcile().await, Ok(None));
        site.time(62);
        assert_eq!(owner.reconcile().await, Ok(None));
        drop(owner);
        // Delivered after silence, but observed less than a minute after
        // the previous event: comparing only the two timestamps misses it.
        site.sample(60, Some(71.0)).await;
        site.time(63);
        let again = site.open().await;
        assert_eq!(again.reconcile().await, Ok(None));
        let runs = again.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs[1].evaluation.decision, Decision::Notify);
        assert_eq!(runs[1].evaluation.since, Some(at(60)));
        assert_eq!(site.mails().len(), 2);
    }
}

pub(super) fn watts(seconds: u64) -> Trigger {
    Trigger::Reading {
        resource: Resource::Location(Place(id(6))),
        binding: Binding(id(11)),
        metric: Metric::Watts,
        threshold: Some(Threshold {
            above: 50.0,
            sustained: Duration::from_secs(seconds),
        }),
    }
}

#[tokio::test]
async fn a_checkpoint_without_capture_continuity_stops_only_that_reading_rule() {
    use sqlx::ConnectOptions;
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, rule(watts(0)))
            .await
            .unwrap();
        owner
            .save(&site.admin, SECOND, None, rule(JOB))
            .await
            .unwrap();
        drop(owner);
        match &site.db {
            Db::Sqlite(path) => {
                let mut db = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query("update automation_rules set document=json_remove(document,'$.checkpoint.stream.Measurements.window') where id=$1")
                    .bind(FIRST.0).execute(&mut db).await.unwrap();
            }
            Db::Postgres(db) => {
                sqlx::query("update automation_rules set document=(document::jsonb #- '{checkpoint,stream,Measurements,window}')::text where id=$1")
                    .bind(FIRST.0).execute(&db.pool).await.unwrap();
            }
        }
        let job = event(42, Evidence::Job(Outcome::Finished));
        site.job(job);
        site.sample(1, Some(73.)).await;
        let again = site.open().await;
        assert_eq!(
            again.preview(&site.admin, FIRST).await,
            Err(Problem::Gap.into())
        );
        again.reconcile().await.unwrap();
        let rules = again.list(&site.admin).await.unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(
            rules.iter().find(|s| s.id == FIRST).unwrap().problem,
            Some(Problem::Gap)
        );
        assert_eq!(
            site.mails()
                .iter()
                .map(|(_, fact)| *fact)
                .collect::<Vec<_>>(),
            [job]
        );
    }
}

#[tokio::test]
async fn sustained_power_restarts_at_committed_evidence_and_never_uses_the_graph() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let status = owner
            .save(&site.admin, FIRST, None, rule(watts(300)))
            .await
            .unwrap();
        site.sample(1, Some(65.0)).await;
        let preview = owner.preview(&site.admin, FIRST).await.unwrap();
        assert_eq!(preview[0].decision, Decision::Skip(Skip::Waiting));
        assert_eq!(owner.list(&site.admin).await, Ok(vec![status]));
        assert_eq!(owner.reconcile().await, Ok(Some(at(301))));
        drop(owner);
        for t in [61, 121, 181, 241, 301] {
            site.sample(t, Some(55.0)).await;
        }
        site.data()
            .observations
            .expire_graph(binding().into(), prism3d_observations::GraphExpiry::Clear)
            .await
            .unwrap();
        let again = site.open().await;
        assert_eq!(
            again.list(&site.admin).await.unwrap()[0].deadline,
            Some(at(301))
        );
        let proof = again.preview(&site.admin, FIRST).await.unwrap();
        assert_eq!(proof.last().unwrap().decision, Decision::Notify);
        assert_eq!(site.mails(), []);
        assert_eq!(again.reconcile().await, Ok(None));
        site.sample(310, Some(80.0)).await;
        again.reconcile().await.unwrap();
        let runs = again.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs[5].evaluation.since, Some(at(1)));
        assert_eq!(runs[5].evaluation.fact.at, at(301));
        assert_eq!(
            runs[6].evaluation.decision,
            Decision::Skip(Skip::AlreadyNotified)
        );
        assert_eq!(
            site.mails(),
            [(runs[5].delivery.unwrap().action, runs[5].evaluation.fact)]
        );
    }
}

#[tokio::test]
async fn silence_outages_estimates_and_out_of_order_samples_break_the_interval() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, rule(watts(60)))
            .await
            .unwrap();
        site.sample(1, Some(75.0)).await;
        assert_eq!(owner.reconcile().await, Ok(Some(at(61))));
        site.time(61);
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails(), []);
        site.time(62);
        assert_eq!(owner.reconcile().await, Ok(None));
        site.sample(63, Some(75.0)).await;
        site.sample(64, None).await;
        site.sample(123, Some(75.0)).await;
        site.submit(
            124,
            m::Reading::Available {
                value: m::Finite::new(75.0).unwrap(),
                target: None,
                quality: m::Quality::Estimated,
            },
        )
        .await;
        site.sample(183, Some(75.0)).await;
        site.sample(182, Some(75.0)).await;
        site.sample(243, Some(75.0)).await;
        assert_eq!(owner.reconcile().await, Ok(Some(at(303))));
        let runs = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs[2].evaluation.fact.evidence, Evidence::Unknown);
        assert_eq!(runs[4].evaluation.decision, Decision::Skip(Skip::Unknown));
        assert_eq!(
            runs[6].evaluation.decision,
            Decision::Skip(Skip::Interrupted)
        );
        assert_eq!(runs[7].evaluation.since, Some(at(243)));
        site.sample(303, Some(50.0)).await;
        assert_eq!(owner.reconcile().await, Ok(None));
        assert_eq!(site.mails(), []);
    }
}

#[tokio::test]
async fn a_qualifying_prefix_cannot_hide_an_outage_beyond_the_page() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(watts(30)))
        .await
        .unwrap();
    for second in 1..=64 {
        site.sample(second, Some(52.0)).await;
    }
    site.sample(65, None).await;
    let deadline = owner.reconcile().await;
    assert_eq!(site.mails(), []);
    assert_eq!(deadline, Ok(Some(at(31))));
    assert_eq!(owner.reconcile().await, Ok(None));
    let recent = owner.history(&site.admin, FIRST).await.unwrap();
    assert_eq!(recent.len(), 64);
    assert_eq!(recent[0].evaluation.fact.at, at(2));
    assert_eq!(
        recent[63].evaluation.decision,
        Decision::Skip(Skip::Unknown)
    );
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn disabled_insufficient_or_interrupted_capture_never_arms_a_rule() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    for (eligibility, problem) in [
        (Eligibility::Disabled, Problem::CaptureDisabled),
        (Eligibility::TooCoarse, Problem::Insufficient),
    ] {
        site.data().policy.write().await.capture = eligibility;
        assert_eq!(
            owner.save(&site.admin, FIRST, None, rule(watts(5))).await,
            Err(problem.into())
        );
    }
    site.data().policy.write().await.capture = Eligibility::Sufficient;
    site.data().policy.write().await.purpose = m::ReadPurpose::History;
    assert_eq!(
        owner.save(&site.admin, FIRST, None, rule(watts(5))).await,
        Err(Problem::Revoked.into())
    );
    site.data().policy.write().await.purpose = m::ReadPurpose::Recovery;
    owner
        .save(&site.admin, FIRST, None, rule(watts(5)))
        .await
        .unwrap();
    site.sample(1, Some(60.0)).await;
    owner.reconcile().await.unwrap();
    site.data().policy.write().await.interrupted = true;
    site.sample(6, Some(60.0)).await;
    owner.reconcile().await.unwrap();
    site.data().policy.write().await.interrupted = false;
    owner.reconcile().await.unwrap();
    let status = owner.list(&site.admin).await.unwrap()[0];
    assert_eq!(status.problem, Some(Problem::Gap));
    assert_eq!(status.deadline, None);
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn binding_metric_resource_and_duration_must_match() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    for metric in [
        Metric::Celsius,
        Metric::HumidityPercent,
        Metric::KilowattHours,
        Metric::Watts,
    ] {
        let trigger = Trigger::Reading {
            resource: if metric == Metric::Watts {
                Resource::Printer(Machine(id(6)))
            } else {
                Resource::Location(Place(id(6)))
            },
            metric,
            binding: Binding(id(11)),
            threshold: None,
        };
        assert_eq!(
            owner.save(&site.admin, FIRST, None, rule(trigger)).await,
            Err(Problem::Missing.into())
        );
    }
    assert_eq!(
        owner
            .save(&site.admin, FIRST, None, rule(watts(86401)))
            .await,
        Err(Error::Invalid)
    );
    assert_eq!(owner.list(&site.admin).await, Ok(vec![]));
}

#[tokio::test]
async fn an_independent_input_must_be_distinct_finite_and_compatible_even_when_disabled() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let test = gated(JOB).condition.unwrap();
    let invalid = [
        ReadingCondition {
            above: f64::NAN,
            ..test
        },
        ReadingCondition {
            binding: Binding(Uuid::nil()),
            ..test
        },
        ReadingCondition {
            resource: Resource::Location(Place(Uuid::nil())),
            ..test
        },
        ReadingCondition {
            metric: Metric::HumidityPercent,
            above: 100.1,
            ..test
        },
        ReadingCondition {
            metric: Metric::Celsius,
            resource: Resource::Printer(Machine(id(5))),
            ..test
        },
    ];
    for condition in invalid {
        let rule = Rule {
            mode: Mode::Disabled,
            condition: Some(condition),
            ..rule(JOB)
        };
        assert_eq!(
            owner.save(&site.admin, FIRST, None, rule).await,
            Err(Error::Invalid)
        );
    }
    assert_eq!(
        owner.save(&site.admin, FIRST, None, gated(watts(2))).await,
        Err(Error::Invalid)
    );
    for mismatch in [
        ReadingCondition {
            binding: Binding(id(50)),
            ..test
        },
        ReadingCondition {
            metric: Metric::KilowattHours,
            ..test
        },
        ReadingCondition {
            resource: Resource::Printer(Machine(id(5))),
            ..test
        },
    ] {
        let rule = Rule {
            condition: Some(mismatch),
            ..rule(JOB)
        };
        assert_eq!(
            owner.save(&site.admin, FIRST, None, rule).await,
            Err(Problem::Missing.into())
        );
    }
    assert_eq!(owner.list(&site.admin).await.unwrap(), []);
}

#[tokio::test]
async fn edits_invalidate_timers_and_never_inherit_an_earlier_enablement() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let first = owner
        .save(&site.admin, FIRST, None, rule(watts(10)))
        .await
        .unwrap();
    site.sample(1, Some(90.0)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(11))));
    let off = Rule {
        mode: Mode::Disabled,
        ..first.rule
    };
    let second = owner
        .save(&site.admin, FIRST, Some(first.revision), off)
        .await
        .unwrap();
    site.sample(11, Some(90.0)).await;
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(owner.list(&site.admin).await, Ok(vec![second]));
    owner
        .save(&site.admin, FIRST, Some(second.revision), first.rule)
        .await
        .unwrap();
    site.sample(12, Some(90.0)).await;
    assert_eq!(owner.reconcile().await, Ok(Some(at(22))));
    site.data().policy.write().await.destination.revision = DestinationRevision(id(41));
    site.sample(22, Some(90.0)).await;
    assert_eq!(owner.reconcile().await, Ok(None));
    assert_eq!(
        owner.list(&site.admin).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn an_unconditional_reading_still_requires_fresh_measured_evidence() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let trigger = Trigger::Reading {
        resource: Resource::Location(Place(id(6))),
        binding: Binding(id(11)),
        metric: Metric::Watts,
        threshold: None,
    };
    owner
        .save(&site.admin, FIRST, None, rule(trigger))
        .await
        .unwrap();
    site.sample(1, Some(15.0)).await;
    site.time(63);
    owner.reconcile().await.unwrap();
    site.sample(64, Some(35.0)).await;
    site.sample(65, Some(0.0)).await;
    owner.reconcile().await.unwrap();
    let runs = owner.history(&site.admin, FIRST).await.unwrap();
    assert_eq!(
        runs[0].evaluation.decision,
        Decision::Skip(Skip::Interrupted)
    );
    assert_eq!(
        runs[1].evaluation.decision,
        Decision::Skip(Skip::Interrupted)
    );
    assert_eq!(runs[2].evaluation.decision, Decision::Notify);
    assert_eq!(site.mails()[0].1.evidence, Evidence::Measured(0.0));
}
