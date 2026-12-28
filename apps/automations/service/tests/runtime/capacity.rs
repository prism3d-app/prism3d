//! Seed outstanding delivery markers in batches, then race actual rules for
//! the final slot. Never depend on UUID ordering to pick the winning rule.
use super::*;
use prism3d_contracts::automations_v1::{Delivery, Run};
use sea_query::Query;
use sea_query_sqlx::SqlxBinder;
use sqlx::ConnectOptions;

async fn seed_pending(db: &Db, owner: Status, count: u128) {
    let mut batch = Query::insert();
    batch.into_table("automation_actions").columns([
        "action",
        "rule",
        "pending_revision",
        "document",
    ]);
    for n in 0..count {
        let serial = owner.id.0.as_u128() * 64 + n;
        let action = ActionId(id(serial));
        let run = Run {
            revision: owner.revision,
            rule: owner.rule,
            evaluated_at: at(2),
            evaluation: Evaluation {
                fact: event(serial, Evidence::Job(Outcome::Finished)),
                since: None,
                condition: None,
                decision: Decision::Notify,
            },
            delivery: Some(Delivery {
                action,
                outcome: OutcomeOfDelivery::Uncertain,
            }),
        };
        batch.values_panic([
            action.0.into(),
            owner.id.0.into(),
            owner.revision.0.into(),
            serde_json::to_string(&run).unwrap().into(),
        ]);
    }
    match db {
        Db::Sqlite(path) => {
            let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
                .filename(path)
                .connect()
                .await
                .unwrap();
            let (sql, args) = batch.build_sqlx(sea_query::SqliteQueryBuilder);
            sqlx::query_with(sqlx::AssertSqlSafe(sql), args)
                .execute(&mut conn)
                .await
                .unwrap();
        }
        Db::Postgres(db) => {
            let (sql, args) = batch.build_sqlx(sea_query::PostgresQueryBuilder);
            sqlx::query_with(sqlx::AssertSqlSafe(sql), args)
                .execute(&db.pool)
                .await
                .unwrap();
        }
    }
}

async fn leave_one_slot(site: &Workshop, owner: &Automations) {
    for n in 100..164 {
        let key = RuleId(id(n));
        let saved = owner.save(&site.admin, key, None, rule(JOB)).await.unwrap();
        seed_pending(&site.db, saved, if n == 100 { 63 } else { 64 }).await;
        let delete = Request::Delete {
            id: key,
            expected: saved.revision,
        };
        assert_eq!(
            request(owner, &site.admin, delete, StatusCode::OK).await,
            "Changed"
        );
    }
    assert_eq!(owner.list(&site.admin).await.unwrap(), []);
    assert_eq!(site.db.counts().await, (64, 0, 4095, 4095));
}

struct OneReceipt;

impl automations_service::ports::Receipts for OneReceipt {
    fn receipt(
        &self,
        action: ActionId,
        _: Destination,
    ) -> Operation<'_, Option<OutcomeOfDelivery>> {
        Box::pin(async move { Ok((action.0 == id(6400)).then_some(OutcomeOfDelivery::Delivered)) })
    }
}

#[tokio::test]
async fn retired_markers_share_the_last_workshop_slot_until_private_settlement() {
    for site in Workshop::both().await {
        let mut owner = site.open().await;
        leave_one_slot(&site, &owner).await;
        let admin = &site.admin;
        owner.save(admin, FIRST, None, rule(JOB)).await.unwrap();
        owner.save(admin, SECOND, None, rule(JOB)).await.unwrap();
        site.data().policy.write().await.outcome = Reply::Uncertain;
        site.job(event(72, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(site.mails().len(), 1);
        let statuses = owner.list(admin).await.unwrap();
        let stopped = statuses
            .iter()
            .find(|s| s.problem == Some(Problem::JournalFull))
            .unwrap();
        assert_eq!(owner.history(admin, stopped.id).await.unwrap(), []);
        assert_eq!(
            owner.preview(admin, stopped.id).await.unwrap()[0].fact.id,
            FactId(id(72))
        );
        assert_eq!(site.db.counts().await, (66, 1, 4096, 4096));
        let scan = owner.reconcile_receipts(&OneReceipt, None).await.unwrap();
        assert_eq!((scan.settled, scan.unresolved), (1, 15));
        assert_eq!(site.db.counts().await, (66, 1, 4095, 4095));
        site.job(event(73, Evidence::Job(Outcome::Finished)));
        owner.reconcile().await.unwrap();
        assert_eq!(site.db.counts().await, (66, 2, 4096, 4096));
        assert_eq!(
            site.mails()
                .iter()
                .map(|(_, fact)| fact.id)
                .collect::<Vec<_>>(),
            [FactId(id(72)), FactId(id(73))]
        );
    }
}
