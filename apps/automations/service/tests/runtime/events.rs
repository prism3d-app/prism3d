use super::*;

#[tokio::test]
async fn enabled_job_starts_at_tail_and_preview_does_not_authorize_or_consume() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let api: &dyn Rules = &owner;
        site.job(event(19, Evidence::Job(Outcome::Finished)));
        let status = api.save(&site.admin, FIRST, None, rule(JOB)).await.unwrap();
        assert_eq!(status.rule.required_capture(FIRST), None);
        let new = event(20, Evidence::Job(Outcome::Finished));
        site.job(new);
        let expected = Evaluation {
            condition: None,
            fact: new,
            since: None,
            decision: Decision::Notify,
        };
        for _ in 0..2 {
            assert_eq!(api.preview(&site.admin, FIRST).await, Ok(vec![expected]));
            assert_eq!(api.list(&site.admin).await, Ok(vec![status]));
            assert_eq!(api.history(&site.admin, FIRST).await, Ok(vec![]));
            assert_eq!(site.mails(), []);
        }
        owner.reconcile().await.unwrap();
        let runs = api.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].revision, status.revision);
        assert_eq!(runs[0].evaluation, expected);
        let delivery = runs[0].delivery.unwrap();
        assert_eq!(delivery.outcome, OutcomeOfDelivery::Delivered);
        assert_eq!(site.mails(), [(delivery.action, new)]);
    }
}

#[tokio::test]
async fn retries_and_corrections_cannot_send_twice_across_restart() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, gated(JOB))
            .await
            .unwrap();
        site.sample(1, Some(51.)).await;
        let finished = event(21, Evidence::Job(Outcome::Finished));
        let corrected = Fact {
            revision: NonZeroU64::new(2).unwrap(),
            evidence: Evidence::Job(Outcome::Stopped),
            ..finished
        };
        site.job(finished);
        owner.reconcile().await.unwrap();
        drop(owner);
        for fact in [finished, corrected, corrected, finished] {
            site.job(fact);
        }
        let again = site.open().await;
        for _ in 0..5 {
            again.reconcile().await.unwrap();
        }
        let runs = again.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[1].evaluation.fact, corrected);
        assert_eq!(runs[1].evaluation.condition, None);
        assert_eq!(
            runs[1].evaluation.decision,
            Decision::Skip(Skip::Correction)
        );
        assert_eq!(runs[1].delivery, None);
        assert_eq!(site.mails(), [(runs[0].delivery.unwrap().action, finished)]);
    }
}

#[tokio::test]
async fn admin_and_historical_resource_access_are_both_required() {
    let site = Workshop::new(false).await;
    let api = site.open().await;
    let stranger = bind_caller_audience().0.issue(true);
    for caller in [&site.member, &stranger] {
        assert_eq!(
            api.save(caller, FIRST, None, rule(JOB)).await,
            Err(Error::Forbidden)
        );
        assert_eq!(api.list(caller).await, Err(Error::Forbidden));
        assert_eq!(api.preview(caller, FIRST).await, Err(Error::Forbidden));
        assert_eq!(api.history(caller, FIRST).await, Err(Error::Forbidden));
    }
    let first = api.save(&site.admin, FIRST, None, rule(JOB)).await.unwrap();
    site.job(event(22, Evidence::Job(Outcome::Failed)));
    api.reconcile().await.unwrap();
    let run = api.history(&site.admin, FIRST).await.unwrap()[0];
    assert_eq!(
        run.evaluation.decision,
        Decision::Skip(Skip::ConditionFalse)
    );
    let new = api
        .save(&site.admin, FIRST, Some(first.revision), rule(DRYING))
        .await
        .unwrap();
    assert_ne!(first.revision, new.revision);
    assert_eq!(
        api.save(&site.admin, FIRST, Some(first.revision), rule(JOB))
            .await,
        Err(Error::Conflict)
    );
    site.data().policy.write().await.hidden = Some(JOB);
    assert_eq!(api.list(&site.admin).await, Ok(vec![new]));
    assert_eq!(api.history(&site.admin, FIRST).await, Err(Error::Forbidden));
    site.data().policy.write().await.hidden = Some(DRYING);
    assert_eq!(api.preview(&site.admin, FIRST).await, Err(Error::Forbidden));
    assert_eq!(api.list(&site.admin).await, Err(Error::Forbidden));
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn a_source_outage_does_not_stop_completed_drying_and_recovery_keeps_the_cursor() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        owner
            .save(&site.admin, SECOND, None, rule(DRYING))
            .await
            .unwrap();
        site.data().policy.write().await.outage = Some(FIRST);
        let session = event(23, Evidence::DryingCompleted);
        site.data().sessions.lock().unwrap().push(session);
        site.job(event(24, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(
            owner.list(&site.admin).await.unwrap()[0].problem,
            Some(Problem::Unavailable)
        );
        assert_eq!(site.mails()[0].1, session);
        site.data().policy.write().await.outage = None;
        site.data().policy.write().await.outcome = Reply::Reject;
        owner.reconcile().await.unwrap();
        assert_eq!(owner.list(&site.admin).await.unwrap()[0].problem, None);
        let failed = owner.history(&site.admin, FIRST).await.unwrap()[0];
        assert_eq!(failed.delivery.unwrap().outcome, OutcomeOfDelivery::Failed);
        assert_eq!(failed.evaluation.decision, Decision::Notify);
        assert_eq!(site.mails().len(), 1);
    }
}

#[tokio::test]
async fn cancellation_after_the_external_effect_leaves_an_uncertain_receipt_not_a_retry() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        site.data().policy.write().await.outcome = Reply::Lost;
        owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        let finished = event(25, Evidence::Job(Outcome::Finished));
        site.job(finished);
        tokio::select! {
            result = owner.reconcile() => panic!("unexpected reply {result:?}"),
            () = site.data().sent.notified() => {}
        }
        drop(owner);
        let again = site.open().await;
        site.job(finished);
        again.reconcile().await.unwrap();
        let runs = again.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs.len(), 1);
        let delivery = runs[0].delivery.unwrap();
        assert_eq!(delivery.outcome, OutcomeOfDelivery::Uncertain);
        assert_eq!(site.mails(), [(delivery.action, finished)]);
    }
}

#[tokio::test]
async fn deployment_cannot_change_between_a_successful_send_and_its_final_commit() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    site.data().policy.write().await.outcome = Reply::Paused;
    let finished = event(27, Evidence::Job(Outcome::Finished));
    site.job(finished);
    assert_eq!(
        recovery::with_pending_settlement(&site, owner.reconcile()).await,
        Ok(None)
    );
    drop(owner);
    let restarted = site.open().await;
    let delivery = restarted.history(&site.admin, FIRST).await.unwrap()[0]
        .delivery
        .unwrap();
    assert_eq!(delivery.outcome, OutcomeOfDelivery::Delivered);
    assert_eq!(site.mails(), [(delivery.action, finished)]);
}

#[tokio::test]
async fn lost_reply_is_bounded_and_reconfiguration_cannot_overtake_a_send() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    site.data().policy.write().await.outcome = Reply::Lost;
    let first = owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    site.job(event(26, Evidence::Job(Outcome::Finished)));
    let mut sweep = Box::pin(owner.reconcile());
    tokio::select! {
        result = &mut sweep => panic!("unexpected reply {result:?}"),
        () = site.data().sent.notified() => {}
    }
    assert!(site.data().policy.try_write().is_err());
    assert!(site.data().version.try_write().is_err());
    assert!(site.data().deployment.try_write().is_err());
    let mut edit = owner.save(&site.admin, FIRST, Some(first.revision), rule(DRYING));
    assert!(futures_util::poll!(&mut edit).is_pending());
    // Cancel the competing request before advancing the send clock. Its
    // SQLite pool acquisition can still be pending at the first yield.
    drop(edit);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(6)).await;
    tokio::time::resume();
    assert_eq!(sweep.await, Ok(None));
    let saved = owner
        .save(&site.admin, FIRST, Some(first.revision), rule(DRYING))
        .await
        .unwrap();
    assert_eq!(saved.rule.trigger, DRYING);
    let run = owner.history(&site.admin, FIRST).await.unwrap()[0];
    assert_eq!(run.revision, first.revision);
    assert_eq!(run.delivery.unwrap().outcome, OutcomeOfDelivery::Uncertain);
}

// Host admission is individually fast enough. Rechecking after acquiring
// the rule fence must still use what remains of the original budget.
struct SlowAdmission(Host);

impl Access for SlowAdmission {
    fn permissions(&self) -> (&dyn Permissions, &Grant) {
        self.0.permissions()
    }

    fn custody(&self) -> Result<Custody, Error> {
        self.0.custody()
    }

    fn admin<'a>(&'a self, hold: &'a AdminHold) -> Operation<'a, Box<dyn Admin>> {
        Box::pin(async move {
            tokio::time::advance(Duration::from_secs(3)).await;
            self.0.admin(hold).await
        })
    }
    fn execution<'a>(&'a self, hold: &'a RunHold) -> Operation<'a, Execution> {
        self.0.execution(hold)
    }
    fn now(&self) -> DateTime<Utc> {
        self.0.now()
    }
}

#[tokio::test]
async fn save_budget_is_shared_across_admission_and_revalidation() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let first = owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    drop(owner);
    let Db::Sqlite(path) = &site.db else {
        unreachable!()
    };
    let slow = Automations::sqlite(path, original(), Arc::new(SlowAdmission(site.host.clone())))
        .await
        .unwrap();
    tokio::time::pause();
    let result = test_support::without_auto_advance(slow.save(
        &site.admin,
        FIRST,
        Some(first.revision),
        rule(DRYING),
    ))
    .await
    .unwrap();
    tokio::time::resume();
    assert_eq!(result, Err(Problem::Unavailable.into()));
    drop(slow);
    assert_eq!(site.open().await.list(&site.admin).await, Ok(vec![first]));
}

#[tokio::test]
async fn startup_and_lost_wakeups_need_no_open_client() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    let (signal, hints) = tokio::sync::watch::channel(());
    let mut worker = Box::pin(owner.run(hints));
    site.job(event(27, Evidence::Job(Outcome::Finished)));
    tokio::select! {
        result = &mut worker => panic!("worker exited {result:?}"),
        () = site.data().sent.notified() => {},
        () = tokio::time::sleep(Duration::from_secs(15)) => panic!("missed startup"),
    }
    drop(signal);
    site.job(event(28, Evidence::Job(Outcome::Finished)));
    tokio::select! {
        result = &mut worker => panic!("worker exited {result:?}"),
        () = site.data().sent.notified() => {},
        () = tokio::time::sleep(Duration::from_secs(15)) => panic!("missed periodic recovery"),
    }
    assert_eq!(site.mails().len(), 2);
}

#[tokio::test]
async fn a_failed_intent_insert_rolls_back_the_explanation_receipt_and_checkpoint() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, gated(JOB))
            .await
            .unwrap();
        site.sample(1, Some(80.)).await;
        let fact = event(44, Evidence::Job(Outcome::Finished));
        site.job(fact);
        site.db.hide_actions(true).await;
        assert_eq!(owner.reconcile().await, Err(Error::Store));
        assert_eq!(owner.history(&site.admin, FIRST).await, Ok(vec![]));
        assert_eq!(site.mails(), []);
        site.db.hide_actions(false).await;
        drop(owner);
        let owner = site.open().await;
        let preview = owner.preview(&site.admin, FIRST).await.unwrap();
        assert_eq!(preview[0].fact, fact);
        assert_eq!(
            preview[0].condition,
            Some(prism3d_contracts::automations_v1::ConditionResult::Passed(
                event(1, Evidence::Measured(80.))
            ))
        );
        owner.reconcile().await.unwrap();
        let committed = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].evaluation, preview[0]);
        assert_eq!(
            site.mails(),
            [(committed[0].delivery.unwrap().action, fact)]
        );
    }
}

impl Db {
    async fn hide_actions(&self, unavailable: bool) {
        let sql = if unavailable {
            "ALTER TABLE automation_actions RENAME TO temporarily_unavailable"
        } else {
            "ALTER TABLE temporarily_unavailable RENAME TO automation_actions"
        };
        match self {
            Self::Postgres(db) => {
                sqlx::query(sql).execute(&db.pool).await.unwrap();
            }
            Self::Sqlite(path) => {
                use sqlx::ConnectOptions;
                let mut connection = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(sql).execute(&mut connection).await.unwrap();
            }
        }
    }
}

#[tokio::test]
async fn a_changed_owner_timeline_or_wrong_fact_family_never_gets_consumed() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let first = owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    site.job(event(45, Evidence::Job(Outcome::Finished)));
    site.data().policy.write().await.generation = Generation(id(46));
    assert_eq!(
        owner.preview(&site.admin, FIRST).await,
        Err(Problem::Gap.into())
    );
    owner.reconcile().await.unwrap();
    assert_eq!(
        owner.list(&site.admin).await.unwrap()[0].problem,
        Some(Problem::Gap)
    );
    owner
        .save(&site.admin, FIRST, Some(first.revision), rule(JOB))
        .await
        .unwrap();
    site.job(event(47, Evidence::DryingCompleted));
    assert_eq!(
        owner.preview(&site.admin, FIRST).await,
        Err(Problem::Gap.into())
    );
    owner.reconcile().await.unwrap();
    assert_eq!(owner.history(&site.admin, FIRST).await, Ok(vec![]));
    assert_eq!(site.mails(), []);
}

#[tokio::test]
async fn concurrent_creation_has_one_winner_and_capacity_is_bounded() {
    let site = Workshop::new(false).await;
    let owner = site.open().await;
    let create = || owner.save(&site.admin, FIRST, None, rule(JOB));
    let (a, b) = tokio::join!(create(), create());
    let saved = match (a, b) {
        (Ok(saved), Err(Error::Conflict)) | (Err(Error::Conflict), Ok(saved)) => saved,
        other => panic!("expected one winner: {other:?}"),
    };
    assert_eq!(owner.list(&site.admin).await, Ok(vec![saved]));
    for n in 2..=64 {
        owner
            .save(&site.admin, RuleId(id(n)), None, rule(JOB))
            .await
            .unwrap();
    }
    assert_eq!(
        owner
            .save(&site.admin, RuleId(id(65)), None, rule(JOB))
            .await,
        Err(Error::Limit)
    );
}
