//! Install the old schema and documents, not a current rule with null fields.

use super::*;
use serde_json::json;
use sqlx::migrate::{MigrateError, Migrator};

const REVISION: Revision = Revision(id(730));
const ACTION: ActionId = ActionId(id(731));

fn v2(migrations: Migrator) -> Migrator {
    Migrator::with_migrations(migrations.iter().take(2).cloned().collect())
}

fn documents(fact: Fact) -> [String; 3] {
    let rule = json!({"trigger": JOB, "mode": Mode::Enabled, "notify": DESTINATION});
    let authority =
        AdminHold::from_guard(Profile(id(16)), GrantRevision(id(17)), ()).record(FIRST, REVISION);
    let checkpoint = json!({
        "stream": {"Records": {"source": id(9), "timeline": id(18)}},
        "position": 1
    });
    let run = json!({
        "revision": REVISION, "rule": rule, "evaluated_at": at(2),
        "evaluation": {"fact": fact, "since": null, "decision": Decision::Notify},
        "delivery": {"action": ACTION, "outcome": OutcomeOfDelivery::Uncertain}
    });
    let state = json!({
        "status": {"id": FIRST, "revision": REVISION, "rule": rule, "problem": null, "deadline": null},
        "authority": authority, "enabled_at": at(0), "checkpoint": checkpoint,
        "progress": {"last": null, "since": null, "notified": false},
        "history": [run]
    });
    [state, json!([rule, authority, at(0), checkpoint]), run].map(|value| value.to_string())
}

async fn install(db: &Db, fact: Fact) {
    let [state, revision, action] = documents(fact);
    macro_rules! seed {
        ($pool:expr, $migrations:expr) => {{
            let pool = $pool;
            v2($migrations).run(pool).await.unwrap();
            sqlx::query("INSERT INTO automation_owner VALUES (1,$1,$2)")
                .bind(id(7))
                .bind(id(8))
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_rules VALUES ($1,$2,$3)")
                .bind(FIRST.0)
                .bind(id(732))
                .bind(state)
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_revisions VALUES ($1,$2,NULL,$3)")
                .bind(REVISION.0)
                .bind(FIRST.0)
                .bind(revision)
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_receipts VALUES ($1,$2,'1')")
                .bind(REVISION.0)
                .bind(fact.id.0)
                .execute(pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO automation_actions VALUES ($1,$2,$3,$4)")
                .bind(ACTION.0)
                .bind(FIRST.0)
                .bind(action)
                .bind(REVISION.0)
                .execute(pool)
                .await
                .unwrap();
        }};
    }
    match db {
        Db::Postgres(db) => seed!(&db.pool, sqlx::migrate!("./migrations/postgres")),
        Db::Sqlite(path) => {
            let pool = sqlx::SqlitePool::connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
            seed!(&pool, sqlx::migrate!("./migrations/sqlite"));
            pool.close().await;
        }
    }
}

#[tokio::test]
async fn upgrade_keeps_pending_receipts_and_history_and_refuses_a_condition_blind_reader() {
    for site in Workshop::both().await {
        let fact = event(733, Evidence::Job(Outcome::Finished));
        install(&site.db, fact).await;
        site.job(fact);
        let mut owner = site.open().await;
        let old = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(old.len(), 1);
        assert_eq!(old[0].rule, rule(JOB));
        assert_eq!(old[0].evaluation.fact, fact);
        assert_eq!(old[0].evaluation.condition, None);
        assert_eq!(
            old[0].delivery.unwrap().outcome,
            OutcomeOfDelivery::Uncertain
        );
        owner.reconcile().await.unwrap();
        assert_eq!(owner.history(&site.admin, FIRST).await.unwrap(), old);
        owner
            .save(&site.admin, FIRST, Some(REVISION), gated(JOB))
            .await
            .unwrap();
        let ledger = Ledger(vec![(ACTION, DESTINATION, OutcomeOfDelivery::Delivered)]);
        assert_eq!(owner.reconcile_receipts(&ledger, None).await, Ok(end(1, 0)));
        let runs = owner.history(&site.admin, FIRST).await.unwrap();
        assert_eq!(
            runs[0].delivery.unwrap().outcome,
            OutcomeOfDelivery::Delivered
        );
        drop(owner);
        let downgrade = match &site.db {
            Db::Postgres(db) => {
                v2(sqlx::migrate!("./migrations/postgres"))
                    .run(&db.pool)
                    .await
            }
            Db::Sqlite(path) => {
                let mut conn = sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(path)
                    .connect()
                    .await
                    .unwrap();
                v2(sqlx::migrate!("./migrations/sqlite"))
                    .run(&mut conn)
                    .await
            }
        };
        assert!(matches!(downgrade, Err(MigrateError::VersionMissing(3))));
        assert_eq!(site.mails(), []);
    }
}
