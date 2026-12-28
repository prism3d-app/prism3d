use super::*;
use automations_service::{ReceiptPage, ports::Receipts};
use prism3d_contracts::automations_v1::{Delivery, Revision, Run};
use sqlx::ConnectOptions;

#[path = "upgrade.rs"]
mod upgrade;

#[derive(Default)]
pub(super) struct PendingReply {
    started: Notify,
    resume: Notify,
    returned: Notify,
}

impl PendingReply {
    pub(super) async fn wait(&self) {
        self.started.notify_one();
        self.resume.notified().await;
        self.returned.notify_one();
    }
}

impl Receipts for PendingReply {
    fn receipt(&self, _: ActionId, _: Destination) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async {
            self.wait().await;
            Ok(Some(OutcomeOfDelivery::Delivered))
        })
    }
}

// Stop the real database writer after the attempt marker is durable.
// The reply future signals and returns within one poll, so observing
// `returned` means the owner has moved on to the blocked settlement.
pub(super) async fn with_pending_settlement<T: std::fmt::Debug>(
    site: &Workshop,
    operation: impl Future<Output = T>,
) -> T {
    use sqlx::Connection;
    let reply = &site.data().reply;
    let deployment = &site.data().deployment;
    tokio::pin!(operation);
    tokio::select! {
        result = &mut operation => panic!("missing request: {result:?}"),
        () = reply.started.notified() => {}
    }
    assert!(deployment.try_write().is_err());
    let Db::Sqlite(path) = &site.db else {
        unreachable!()
    };
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .connect()
        .await
        .unwrap();
    let tx = conn.begin_with("BEGIN IMMEDIATE").await.unwrap();
    reply.resume.notify_one();
    tokio::select! {
        result = &mut operation => panic!("settled despite writer: {result:?}"),
        () = reply.returned.notified() => {}
    }
    assert!(deployment.try_write().is_err());
    tx.rollback().await.unwrap();
    // Settlement can yield again while loading the row or committing it.
    let result = std::future::poll_fn(|cx| {
        let result = operation.as_mut().poll(cx);
        if result.is_pending() {
            assert!(deployment.try_write().is_err());
        }
        result
    })
    .await;
    assert!(deployment.try_write().is_ok());
    result
}

#[tokio::test]
async fn receipt_lookup_and_settlement_exclude_restore_until_the_outcome_is_durable() {
    let site = Workshop::new(false).await;
    let mut owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    site.data().policy.write().await.outcome = Reply::Uncertain;
    site.job(event(91, Evidence::Job(Outcome::Finished)));
    owner.reconcile().await.unwrap();
    let delivered = site.mails();
    assert_eq!(delivered.len(), 1);
    site.data().deployment.write().await.1 = Admission::Recovery;
    let lookup = owner.reconcile_receipts(&site.data().reply, None);
    assert_eq!(with_pending_settlement(&site, lookup).await, Ok(end(1, 0)));
    drop(owner);
    let restarted = site.open().await;
    let run = restarted.history(&site.admin, FIRST).await.unwrap()[0];
    assert_eq!(run.delivery.unwrap().outcome, OutcomeOfDelivery::Delivered);
    assert_eq!(site.mails(), delivered);
}

struct Ledger(Vec<(ActionId, Destination, OutcomeOfDelivery)>);

impl Receipts for Ledger {
    fn receipt(
        &self,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async move {
            Ok(self
                .0
                .iter()
                .find(|(a, d, _)| (*a, *d) == (action, destination))
                .map(|(_, _, result)| *result))
        })
    }
}

fn end(settled: usize, unresolved: usize) -> ReceiptPage {
    ReceiptPage {
        settled,
        unresolved,
        lookup_errors: Vec::new(),
        next: None,
    }
}

#[tokio::test]
async fn schema_one_pins_only_unresolved_attempts_to_their_original_revision() {
    let revision = Revision(id(601));
    let marker = Run {
        revision,
        rule: rule(JOB),
        evaluated_at: at(2),
        evaluation: Evaluation {
            condition: None,
            fact: event(12, Evidence::Job(Outcome::Finished)),
            decision: Decision::Notify,
            since: None,
        },
        delivery: None,
    };
    macro_rules! migrate {
        ($conn:expr, $migrations:expr) => {{
            let mut conn = $conn;
            let migrations = $migrations;
            sqlx::migrate::Migrator::with_migrations(migrations.iter().take(1).cloned().collect())
                .run(&mut *conn)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_rules VALUES ($1, $2, '{}')")
                .bind(FIRST.0)
                .bind(id(603))
                .execute(&mut *conn)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_revisions VALUES ($1, $2, NULL, '{}')")
                .bind(revision.0)
                .bind(FIRST.0)
                .execute(&mut *conn)
                .await
                .unwrap();
            for (action, outcome) in [
                (ActionId(id(1)), OutcomeOfDelivery::Delivered),
                (ActionId(id(2)), OutcomeOfDelivery::Uncertain),
                (ActionId(id(3)), OutcomeOfDelivery::Failed),
            ] {
                let run = Run {
                    delivery: Some(Delivery { action, outcome }),
                    ..marker
                };
                sqlx::query("INSERT INTO automation_actions VALUES ($1, $2, $3)")
                    .bind(action.0)
                    .bind(FIRST.0)
                    .bind(serde_json::to_string(&run).unwrap())
                    .execute(&mut *conn)
                    .await
                    .unwrap();
            }
            migrations.run(&mut *conn).await.unwrap();
            let rows: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
                "SELECT action, pending_revision FROM automation_actions ORDER BY action",
            )
            .fetch_all(&mut *conn)
            .await
            .unwrap();
            assert_eq!(
                rows,
                [(id(1), None), (id(2), Some(revision.0)), (id(3), None)]
            );
        }};
    }
    let sqlite = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    migrate!(
        sqlite.acquire().await.unwrap(),
        sqlx::migrate!("./migrations/sqlite")
    );
    let pg = test_support::postgres().await;
    migrate!(
        pg.pool.acquire().await.unwrap(),
        sqlx::migrate!("./migrations/postgres")
    );
}

impl Db {
    pub(super) async fn counts(&self) -> (i64, i64, i64, i64) {
        let query = "SELECT
            (SELECT COUNT(*) FROM automation_revisions),
            (SELECT COUNT(*) FROM automation_receipts),
            (SELECT COUNT(*) FROM automation_actions),
            (SELECT COUNT(*) FROM automation_actions WHERE pending_revision IS NOT NULL)";
        match self {
            Self::Postgres(db) => sqlx::query_as(query).fetch_one(&db.pool).await.unwrap(),
            Self::Sqlite(path) => {
                let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query_as(query).fetch_one(&mut conn).await.unwrap()
            }
        }
    }
}

struct Offline;
impl Receipts for Offline {
    fn receipt(&self, _: ActionId, _: Destination) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async { Err(Problem::Unavailable.into()) })
    }
}

struct Refuse(ActionId);
impl Receipts for Refuse {
    fn receipt(
        &self,
        action: ActionId,
        _: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async move {
            if action == self.0 {
                return Err(Error::Forbidden);
            }
            Ok(Some(OutcomeOfDelivery::Delivered))
        })
    }
}

#[tokio::test]
async fn a_refused_historical_lookup_does_not_block_a_different_rule() {
    for site in Workshop::both().await {
        let mut owner = site.open().await;
        owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        owner
            .save(&site.admin, SECOND, None, rule(DRYING))
            .await
            .unwrap();
        site.data().policy.write().await.outcome = Reply::Uncertain;
        site.job(event(50, Evidence::Job(Outcome::Finished)));
        site.data()
            .sessions
            .lock()
            .unwrap()
            .push(event(51, Evidence::DryingCompleted));
        owner.reconcile().await.unwrap();
        let before = site.mails();
        let first = before.iter().map(|(action, _)| action.0).min().unwrap();
        let refused = ActionId(first);
        let result = owner.reconcile_receipts(&Refuse(refused), None).await;
        assert_eq!(site.db.counts().await, (2, 2, 2, 1));
        assert_eq!(
            result,
            Ok(ReceiptPage {
                lookup_errors: vec![(refused, Error::Forbidden)],
                ..end(1, 1)
            })
        );
        let mut outcomes = [
            owner.history(&site.admin, FIRST).await.unwrap()[0]
                .delivery
                .unwrap(),
            owner.history(&site.admin, SECOND).await.unwrap()[0]
                .delivery
                .unwrap(),
        ];
        outcomes.sort_by_key(|d| d.action.0);
        assert_eq!(outcomes[0].action, refused);
        assert_eq!(outcomes[0].outcome, OutcomeOfDelivery::Uncertain);
        assert_eq!(outcomes[1].outcome, OutcomeOfDelivery::Delivered);
        let ledger = Ledger(vec![(refused, DESTINATION, OutcomeOfDelivery::Failed)]);
        assert_eq!(owner.reconcile_receipts(&ledger, None).await, Ok(end(1, 0)));
        assert_eq!(site.mails(), before);
    }
}

#[tokio::test]
async fn disabling_reclaims_legacy_settled_actions_outside_visible_history() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let first = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        site.job(event(51, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        let visible = owner.history(&site.admin, FIRST).await.unwrap();
        let mut old = visible[0];
        old.delivery.as_mut().unwrap().action = ActionId(id(52));
        old.evaluation.fact.id = FactId(id(53));
        let document = serde_json::to_string(&old).unwrap();
        let insert = "INSERT INTO automation_actions (action, rule, document) VALUES ($1, $2, $3)";
        match &site.db {
            Db::Sqlite(path) => {
                let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(insert)
                    .bind(id(52))
                    .bind(FIRST.0)
                    .bind(document)
                    .execute(&mut conn)
                    .await
                    .unwrap();
            }
            Db::Postgres(db) => {
                sqlx::query(insert)
                    .bind(id(52))
                    .bind(FIRST.0)
                    .bind(document)
                    .execute(&db.pool)
                    .await
                    .unwrap();
            }
        }
        assert_eq!(site.db.counts().await, (1, 1, 2, 0));
        let disabled = Rule {
            mode: Mode::Disabled,
            ..first.rule
        };
        owner
            .save(&site.admin, FIRST, Some(first.revision), disabled)
            .await
            .unwrap();
        assert_eq!(site.db.counts().await, (2, 0, 1, 0));
        assert_eq!(owner.history(&site.admin, FIRST).await.unwrap(), visible);
    }
}

struct SlowHost;
impl Receipts for SlowHost {
    fn receipt(&self, _: ActionId, _: Destination) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async {
            tokio::time::advance(Duration::from_secs(6)).await;
            tokio::task::yield_now().await;
            Ok(Some(OutcomeOfDelivery::Delivered))
        })
    }
}

#[tokio::test]
async fn timeout_or_a_mismatched_journal_cannot_settle_a_run() {
    let site = Workshop::new(false).await;
    let mut owner = site.open().await;
    owner
        .save(&site.admin, FIRST, None, rule(JOB))
        .await
        .unwrap();
    site.data().policy.write().await.outcome = Reply::Uncertain;
    site.job(event(90, Evidence::Job(Outcome::Finished)));
    owner.reconcile().await.unwrap();
    let original = owner.history(&site.admin, FIRST).await.unwrap();
    let action = site.mails()[0].0;
    tokio::time::pause();
    let result = test_support::without_auto_advance(owner.reconcile_receipts(&SlowHost, None))
        .await
        .unwrap();
    tokio::time::resume();
    assert_eq!(
        result,
        Ok(ReceiptPage {
            lookup_errors: vec![(action, Problem::Unavailable.into())],
            ..end(0, 1)
        })
    );
    let Db::Sqlite(path) = &site.db else {
        unreachable!()
    };
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(path)
        .connect()
        .await
        .unwrap();
    sqlx::query("UPDATE automation_actions SET action = ?")
        .bind(id(91))
        .execute(&mut conn)
        .await
        .unwrap();
    assert_eq!(
        owner.reconcile_receipts(&Offline, None).await,
        Err(Error::Store)
    );
    let mut different = original[0];
    different.evaluated_at = at(42);
    sqlx::query("UPDATE automation_actions SET action = ?, document = ?")
        .bind(action.0)
        .bind(serde_json::to_string(&different).unwrap())
        .execute(&mut conn)
        .await
        .unwrap();
    let ledger = Ledger(vec![(action, DESTINATION, OutcomeOfDelivery::Delivered)]);
    assert_eq!(
        owner.reconcile_receipts(&ledger, None).await,
        Err(Error::Store)
    );
    assert_eq!(owner.history(&site.admin, FIRST).await.unwrap(), original);
    assert_eq!(site.db.counts().await, (1, 1, 1, 1));
}

async fn expect_unsettled(reader: &mut Automations, action: ActionId, replacement: Destination) {
    assert_eq!(
        reader.reconcile_receipts(&Offline, None).await,
        Ok(ReceiptPage {
            lookup_errors: vec![(action, Problem::Unavailable.into())],
            ..end(0, 1)
        })
    );
    let wrong = Ledger(vec![(action, replacement, OutcomeOfDelivery::Delivered)]);
    assert_eq!(reader.reconcile_receipts(&wrong, None).await, Ok(end(0, 1)));
    let pending = Ledger(vec![(action, DESTINATION, OutcomeOfDelivery::Uncertain)]);
    assert_eq!(
        reader.reconcile_receipts(&pending, None).await,
        Ok(end(0, 1))
    );
}

#[tokio::test]
async fn restored_attempt_needs_its_original_receipt_even_after_an_edit_and_revocation() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let saved = owner
            .save(&site.admin, FIRST, None, gated(JOB))
            .await
            .unwrap();
        site.sample(1, Some(99.)).await;
        site.data().policy.write().await.outcome = Reply::Lost;
        let job = event(100, Evidence::Job(Outcome::Finished));
        site.job(job);
        tokio::select! {
            result = owner.reconcile() => panic!("unexpected reply {result:?}"),
            () = site.data().sent.notified() => {}
        }
        let action = site.mails()[0].0;
        let new = Destination {
            revision: DestinationRevision(id(80)),
            ..DESTINATION
        };
        let disabled = Rule {
            mode: Mode::Disabled,
            notify: new,
            ..rule(DRYING)
        };
        let status = owner
            .save(&site.admin, FIRST, Some(saved.revision), disabled)
            .await
            .unwrap();
        let captured = images::image(&site, &owner, 81).await;
        drop(owner);
        site.sample(1, Some(2.)).await;
        *site.data().version.write().await = GrantRevision(id(82));
        let restored = images::copy(&site, captured).await;
        *site.data().deployment.write().await = (recovered(), Admission::Recovery);
        let mut reader = restored.open(&site.host, recovered()).await.unwrap();
        expect_unsettled(&mut reader, action, new).await;
        let runs = reader.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs[0].rule, gated(JOB));
        assert_eq!(
            runs[0].evaluation.condition,
            Some(prism3d_contracts::automations_v1::ConditionResult::Passed(
                event(1, Evidence::Measured(99.))
            ))
        );
        assert_eq!(
            runs[0].delivery.unwrap().outcome,
            OutcomeOfDelivery::Uncertain
        );
        let confirmed = Ledger(vec![(action, DESTINATION, OutcomeOfDelivery::Delivered)]);
        assert_eq!(
            reader.reconcile_receipts(&confirmed, None).await,
            Ok(end(1, 0))
        );
        drop(reader);
        let mut restarted = restored.open(&site.host, recovered()).await.unwrap();
        assert_eq!(
            restarted.reconcile_receipts(&Offline, None).await,
            Ok(end(0, 0))
        );
        let mut expected = runs[0];
        expected.delivery.as_mut().unwrap().outcome = OutcomeOfDelivery::Delivered;
        assert_eq!(
            restarted.history(&site.admin, FIRST).await.unwrap(),
            [expected]
        );
        assert_eq!(restarted.list(&site.admin).await.unwrap(), [status]);
        assert_eq!(site.mails(), [(action, job)]);
        site.data().policy.write().await.hidden = Some(JOB);
        assert_eq!(
            restarted.history(&site.admin, FIRST).await,
            Err(Error::Forbidden)
        );
    }
}

#[tokio::test]
async fn history_rotation_neither_forgets_job_ids_nor_drops_outstanding_actions() {
    for site in Workshop::both().await {
        let mut owner = site.open().await;
        let first = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        site.data().policy.write().await.outcome = Reply::Uncertain;
        let finished = Evidence::Job(Outcome::Finished);
        site.job(event(100, finished));
        owner.reconcile().await.unwrap();
        let action = site.mails()[0].0;
        site.data().policy.write().await.outcome = Reply::Accept;
        for n in 101..=165 {
            site.job(event(n, finished));
            owner.reconcile().await.unwrap();
        }
        site.job(event(101, finished));
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 66);
        assert_eq!(site.db.counts().await, (1, 66, 65, 1));
        let next = owner
            .save(
                &site.admin,
                FIRST,
                Some(first.revision),
                rule(readings::watts(0)),
            )
            .await
            .unwrap();
        assert_eq!(site.db.counts().await, (2, 0, 65, 1));
        for second in 1..=65 {
            site.sample(second, Some(1.0)).await;
        }
        owner.reconcile().await.unwrap();
        owner.reconcile().await.unwrap();
        let newest = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(newest.len(), 64);
        assert_eq!(newest[0].evaluation.fact.at, at(2));
        assert_eq!(site.db.counts().await, (2, 64, 1, 1));
        let saved = owner
            .save(&site.admin, FIRST, Some(next.revision), rule(JOB))
            .await
            .unwrap();
        assert_eq!(site.db.counts().await, (3, 0, 1, 1));
        let ledger = Ledger(vec![(action, DESTINATION, OutcomeOfDelivery::Failed)]);
        assert_eq!(owner.reconcile_receipts(&ledger, None).await, Ok(end(1, 0)));
        assert_eq!(owner.history(&site.admin, FIRST).await.unwrap(), newest);
        owner
            .save(&site.admin, FIRST, Some(saved.revision), rule(DRYING))
            .await
            .unwrap();
        assert_eq!(site.db.counts().await, (2, 0, 0, 0));
        assert_eq!(site.mails().len(), 66);
    }
}

async fn settle_last_page(site: &Workshop, owner: &mut Automations) {
    let mut ids: Vec<_> = site.mails()[..64].iter().map(|m| m.0).collect();
    ids.sort_by_key(|a| a.0);
    let ledger = Ledger(vec![(ids[63], DESTINATION, OutcomeOfDelivery::Failed)]);
    let mut after = None;
    for n in [15, 31, 47] {
        let page = owner.reconcile_receipts(&ledger, after).await.unwrap();
        assert_eq!(
            page,
            ReceiptPage {
                settled: 0,
                unresolved: 16,
                lookup_errors: Vec::new(),
                next: Some(ids[n])
            }
        );
        after = page.next;
    }
    assert_eq!(
        owner.reconcile_receipts(&ledger, after).await,
        Ok(end(1, 15))
    );
    let history = owner.history(&site.admin, FIRST).await.unwrap();
    let delivery = history
        .iter()
        .find_map(|r| r.delivery.filter(|d| d.action == ids[63]))
        .unwrap();
    assert_eq!(delivery.outcome, OutcomeOfDelivery::Failed);
}

async fn inspect_blocked_job(site: &Workshop, owner: &Automations, n: u128) {
    let expected = Evaluation {
        condition: None,
        fact: event(n, Evidence::Job(Outcome::Finished)),
        since: None,
        decision: Decision::Notify,
    };
    let before = owner.list(&site.admin).await.unwrap();
    assert_eq!(before[0].problem, Some(Problem::JournalFull));
    assert_eq!(
        owner.preview(&site.member, FIRST).await,
        Err(Error::Forbidden)
    );
    for _ in 0..2 {
        assert_eq!(owner.preview(&site.admin, FIRST).await, Ok(vec![expected]));
    }
    assert_eq!(owner.list(&site.admin).await.unwrap(), before);
}

#[tokio::test]
async fn a_full_uncertainty_journal_stops_only_its_rule_and_requires_review() {
    for site in Workshop::both().await {
        let mut owner = site.open().await;
        let saved = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        owner
            .save(&site.admin, SECOND, None, rule(DRYING))
            .await
            .unwrap();
        site.data().policy.write().await.outcome = Reply::Uncertain;
        for n in 1..=64 {
            site.job(event(n, Evidence::Job(Outcome::Finished)));
            owner.reconcile().await.unwrap();
        }
        let session = event(99, Evidence::DryingCompleted);
        site.data().policy.write().await.outcome = Reply::Accept;
        site.data().sessions.lock().unwrap().push(session);
        site.job(event(65, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        inspect_blocked_job(&site, &owner, 65).await;
        assert_eq!(site.mails().len(), 65);
        assert_eq!(site.mails()[64].1, session);
        assert_eq!(site.db.counts().await, (2, 65, 65, 64));
        let off = Rule {
            mode: Mode::Disabled,
            ..rule(JOB)
        };
        let disabled = owner
            .save(&site.admin, FIRST, Some(saved.revision), off)
            .await
            .unwrap();
        assert_eq!(
            owner
                .save(&site.admin, FIRST, Some(disabled.revision), rule(JOB))
                .await,
            Err(Problem::JournalFull.into())
        );
        settle_last_page(&site, &mut owner).await;
        owner
            .save(&site.admin, FIRST, Some(disabled.revision), rule(JOB))
            .await
            .unwrap();
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 65);
        assert_eq!(site.db.counts().await, (3, 1, 65, 63));
    }
}

impl Db {
    async fn fill_record_journal(&self, revision: Uuid) {
        match self {
            Self::Sqlite(path) => {
                let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(
                    "WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL
                    SELECT n+1 FROM ids WHERE n < 32768)
                    INSERT INTO automation_receipts(revision, fact, highest)
                    SELECT ?, unhex(printf('%032x', n)), '1' FROM ids",
                )
                .bind(revision)
                .execute(&mut conn)
                .await
                .unwrap();
            }
            Self::Postgres(db) => {
                sqlx::query(
                    "INSERT INTO automation_receipts(revision, fact, highest)
                    SELECT $1, lpad(to_hex(n), 32, '0')::uuid, '1'
                    FROM generate_series(1, 32768) AS n",
                )
                .bind(revision)
                .execute(&db.pool)
                .await
                .unwrap();
            }
        }
    }
}

#[tokio::test]
async fn record_capacity_allows_corrections_but_never_evicts_an_id_to_admit_another() {
    for site in Workshop::both().await {
        let owner = site.open().await;
        let first = owner
            .save(&site.admin, FIRST, None, rule(JOB))
            .await
            .unwrap();
        site.db.fill_record_journal(first.revision.0).await;
        let job = event(1, Evidence::Job(Outcome::Finished));
        site.job(job);
        site.job(Fact {
            revision: NonZeroU64::new(2).unwrap(),
            ..job
        });
        site.job(event(32769, job.evidence));
        owner.reconcile().await.unwrap();
        owner.reconcile().await.unwrap();
        owner.reconcile().await.unwrap();
        inspect_blocked_job(&site, &owner, 32769).await;
        let runs = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(
            runs[0].evaluation.decision,
            Decision::Skip(Skip::Correction)
        );
        assert_eq!(site.db.counts().await, (1, 32768, 0, 0));
        assert_eq!(site.mails(), []);
        owner
            .save(&site.admin, FIRST, Some(first.revision), rule(JOB))
            .await
            .unwrap();
        assert_eq!(site.db.counts().await, (2, 0, 0, 0));
        let fresh = event(32770, job.evidence);
        site.job(fresh);
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 1);
        assert_eq!(site.mails()[0].1, fresh);
    }
}
