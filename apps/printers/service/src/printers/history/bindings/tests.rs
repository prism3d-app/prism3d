use std::time::Duration;

use crate::{printers::store, test_database::Database};

use super::*;

const PRINTER: Uuid = Uuid::from_u128(1);
const REVISION: Uuid = Uuid::from_u128(2);
const NEXT: Uuid = Uuid::from_u128(3);
const OTHER: Uuid = Uuid::from_u128(4);

fn instant(seconds: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(seconds, 123_456_789).unwrap()
}

fn fan(key: &str, channel: u128) -> Channel<'_> {
    Channel {
        key,
        capability: Capability::FanSpeed,
        channel: Uuid::from_u128(channel).into(),
    }
}

async fn printer(pool: &Pool, id: Uuid) -> Connection {
    let insert = Query::insert()
        .into_table("printers")
        .columns(["id", "name", "address", "connection_revision", "status"])
        .values_panic([
            id.into(),
            "Fixture".into(),
            "fixture.test".into(),
            REVISION.into(),
            "unavailable".into(),
        ])
        .take();
    query_pool!(pool, insert, query_with, execute).unwrap();
    store::connection(pool, id).await.unwrap().unwrap()
}

async fn restart(pool: &Pool) -> Pool {
    let fresh = match pool {
        Pool::Sqlite(db) => Pool::Sqlite(sqlx::SqlitePool::connect_lazy_with(
            (*db.connect_options()).clone(),
        )),
        Pool::Postgres(db) => Pool::Postgres(sqlx::PgPool::connect_lazy_with(
            (*db.connect_options()).clone(),
        )),
    };
    pool.close().await;
    fresh.migrate().await.unwrap();
    fresh
}

async fn graph(pool: &Pool, key: &str) -> Option<BindingScope> {
    resolve(pool, PRINTER, REVISION, key).await.unwrap()
}

async fn observe(
    pool: &Pool,
    printer: &Connection,
    at: DateTime<Utc>,
    channels: &[Channel<'_>],
) -> sqlx::Result<Option<Vec<BindingScope>>> {
    Ok(poll(pool, printer, at, channels)
        .await?
        .map(|(scopes, _)| scopes))
}

async fn known(pool: &Pool, printer: &Connection) -> sqlx::Result<Option<Vec<BindingScope>>> {
    observe(pool, printer, instant(0), &[]).await
}

#[tokio::test]
async fn a_print_omits_late_and_ambiguous_sensors_without_hiding_independent_channels() {
    let db = Database::new().await;
    let printer = printer(&db.pool, PRINTER).await;
    let part = fan("fan:Part", 7);
    let other = fan("fan:provider-private", 8);
    let shared = fan("fan:Chamber", 9);
    observe(&db.pool, &printer, instant(10), &[part, other, shared])
        .await
        .unwrap();
    let later = [fan("fan:Chamber", 10), fan("fan:Auxiliary", 11)];
    observe(&db.pool, &printer, instant(20), &later)
        .await
        .unwrap();
    let mut tx = db.pool.read().await.unwrap();
    let channels = print::channels(&mut tx, PRINTER, REVISION, instant(10))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(channels).unwrap(),
        serde_json::json!([
            {"id":Uuid::from_u128(7), "capability":"fan_speed", "label":"Part fan"},
            {"id":Uuid::from_u128(8), "capability":"fan_speed", "label":null}
        ])
    );
}

#[tokio::test]
async fn an_oversized_channel_directory_cannot_conceal_a_duplicate_beyond_the_budget() {
    let db = Database::new().await;
    let printer = printer(&db.pool, PRINTER).await;
    let channels: Vec<_> = (1..=257).map(|id| fan("fan:Part", id)).collect();
    observe(&db.pool, &printer, instant(10), &channels)
        .await
        .unwrap();
    let mut tx = db.pool.read().await.unwrap();
    let result = print::channels(&mut tx, PRINTER, REVISION, instant(10)).await;
    assert!(matches!(result, Err(sqlx::Error::Protocol(_))));
}

#[tokio::test]
async fn a_renamed_sensor_keeps_its_exact_scope_across_offline_restart_without_samples() {
    let db = Database::new().await;
    let printer = printer(&db.pool, PRINTER).await;
    let original = fan("fan:Side", 7);
    let renamed = fan("fan:Part", 7);
    let initial = observe(&db.pool, &printer, instant(100), &[original])
        .await
        .unwrap()
        .unwrap();
    let scope = initial[0];
    assert_eq!(scope.resource, Resource::Machine(PRINTER.into()));
    assert_eq!(scope.revision, REVISION.into());
    assert_eq!(scope.series.generation, REVISION.into());
    assert_eq!(scope.series.device, PRINTER.into());
    assert_eq!(scope.series.capability, Capability::FanSpeed);
    assert_eq!(scope.series.channel, original.channel);
    assert_eq!(Uuid::from(scope.series.source).get_version_num(), 5);
    assert_eq!(scope.from, instant(100));
    assert_eq!(scope.until, None);
    assert_eq!(graph(&db.pool, original.key).await, Some(scope));
    assert_eq!(
        observe(&db.pool, &printer, instant(200), &[renamed])
            .await
            .unwrap(),
        Some(initial.clone())
    );
    let fresh = restart(&db.pool).await;
    assert_eq!(graph(&fresh, renamed.key).await, Some(scope));
    assert_eq!(graph(&fresh, original.key).await, None);
    assert_eq!(graph(&fresh, "fan:part").await, None);
    assert_eq!(known(&fresh, &printer).await.unwrap(), Some(initial));
    assert!(stale(&fresh).await.unwrap().is_empty());
    let samples = Query::select().expr(1).from("readings").take();
    let kept: Option<i32> =
        query_pool!(&fresh, samples, query_scalar_with, fetch_optional).unwrap();
    assert_eq!(kept, None);
    fresh.close().await;
}

#[tokio::test]
async fn two_fans_sharing_a_label_hide_only_that_key_until_they_can_be_distinguished() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = printer(pool, PRINTER).await;
    let left = fan("fan:Duct", 8);
    let right = fan("fan:Duct", 9);
    let bed = Channel {
        key: "bed",
        capability: Capability::Temperature,
        channel: left.channel,
    };
    let first = observe(pool, &printer, instant(10), &[left])
        .await
        .unwrap()
        .unwrap()[0];
    assert_eq!(graph(pool, left.key).await, Some(first));
    let scopes = observe(pool, &printer, instant(20), &[right, bed, left])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(scopes.len(), 3);
    assert_eq!(graph(pool, left.key).await, None);
    let heater = graph(pool, bed.key).await.unwrap();
    assert_eq!(heater.series.capability, Capability::Temperature);
    assert_eq!(heater.from, instant(20));
    observe(pool, &printer, instant(30), &[left]).await.unwrap();
    assert_eq!(graph(pool, left.key).await, None);
    let renamed = fan("fan:Right", 9);
    observe(pool, &printer, instant(40), &[renamed])
        .await
        .unwrap();
    assert_eq!(graph(pool, left.key).await, Some(first));
    let other = graph(pool, renamed.key).await.unwrap();
    assert_eq!(other.series.channel, right.channel);
    assert_eq!(other.from, instant(20));
    let outage = known(pool, &printer).await.unwrap().unwrap();
    assert_eq!(outage.len(), 3);
    for expected in [first, other, heater] {
        assert!(outage.contains(&expected));
    }
}

#[tokio::test]
async fn a_repeated_channel_has_no_key_but_still_gets_one_outage() {
    let db = Database::new().await;
    let printer = printer(&db.pool, PRINTER).await;
    let original = fan("fan:A", 5);
    let duplicate = fan("fan:B", 5);
    let scopes = observe(&db.pool, &printer, instant(10), &[original, duplicate])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(scopes.len(), 1);
    assert_eq!(graph(&db.pool, original.key).await, None);
    assert_eq!(graph(&db.pool, duplicate.key).await, None);
    assert_eq!(known(&db.pool, &printer).await.unwrap(), Some(scopes));
    // Discarding repeated hardware must not promote another sensor with
    // a duplicated browser label to the only match.
    let collision = [original, duplicate, fan("fan:A", 6)];
    observe(&db.pool, &printer, instant(20), &collision)
        .await
        .unwrap();
    assert_eq!(graph(&db.pool, original.key).await, None);
    let single = fan("fan:A", 6);
    observe(&db.pool, &printer, instant(30), &[single])
        .await
        .unwrap();
    assert_eq!(
        graph(&db.pool, single.key).await.unwrap().series.channel,
        single.channel
    );
    observe(&db.pool, &printer, instant(40), &[original, original])
        .await
        .unwrap();
    assert_eq!(graph(&db.pool, original.key).await, None);
}

#[tokio::test]
async fn a_provider_meter_cannot_become_a_dedicated_printer_channel() {
    let db = Database::new().await;
    let printer = printer(&db.pool, PRINTER).await;
    let meter = Channel {
        key: "power",
        capability: Capability::Power,
        channel: Uuid::from_u128(5).into(),
    };
    let inputs = [fan("fan:A", 6), meter];
    assert!(matches!(
        observe(&db.pool, &printer, instant(10), &inputs).await,
        Err(sqlx::Error::Protocol(_))
    ));
    assert_eq!(known(&db.pool, &printer).await.unwrap(), Some(Vec::new()));
}

async fn refuse_writes(pool: &Pool, refuse: bool) {
    match pool {
        Pool::Postgres(db) => {
            let sql = if refuse {
                "create function refuse_write() returns trigger language plpgsql as
                 $$ begin raise exception 'fixture write refused'; end $$;
                 create trigger refuse_write before insert or update on printer_history_bindings
                 for each row execute function refuse_write();"
            } else {
                "drop trigger refuse_write on printer_history_bindings"
            };
            sqlx::raw_sql(sql).execute(db).await.unwrap();
        }
        Pool::Sqlite(db) => {
            let sql = if refuse {
                "create trigger refuse_write before insert on printer_history_bindings
                 begin select raise(abort, 'fixture write refused'); end;
                 create trigger refuse_update before update on printer_history_bindings
                 begin select raise(abort, 'fixture write refused'); end;"
            } else {
                "drop trigger refuse_write; drop trigger refuse_update;"
            };
            sqlx::raw_sql(sql).execute(db).await.unwrap();
        }
    }
}

#[tokio::test]
async fn unchanged_polls_need_no_writes_and_a_failed_rename_leaves_the_old_key_intact() {
    let db = Database::new().await;
    let pool = &db.pool;
    let printer = printer(pool, PRINTER).await;
    let original = fan("fan:Side", 7);
    let renamed = fan("fan:Part", 7);
    let before = observe(pool, &printer, instant(10), &[original])
        .await
        .unwrap();
    refuse_writes(pool, true).await;
    assert_eq!(
        observe(pool, &printer, instant(20), &[original])
            .await
            .unwrap(),
        before
    );
    assert!(matches!(
        observe(pool, &printer, instant(30), &[renamed]).await,
        Err(sqlx::Error::Database(_))
    ));
    let scope = before.unwrap()[0];
    assert_eq!(graph(pool, original.key).await, Some(scope));
    assert_eq!(graph(pool, renamed.key).await, None);
    refuse_writes(pool, false).await;
    observe(pool, &printer, instant(40), &[renamed])
        .await
        .unwrap();
    assert_eq!(graph(pool, renamed.key).await, Some(scope));
}

#[tokio::test]
async fn replacement_fences_a_waiting_poll_and_retirement_cannot_erase_the_new_generation() {
    let db = Database::new().await;
    let pool = &db.pool;
    let old = printer(pool, PRINTER).await;
    let inputs = [fan("fan:Part", 6)];
    let original = observe(pool, &old, instant(10), &inputs)
        .await
        .unwrap()
        .unwrap();
    let mut edit = pool.begin().await.unwrap();
    let update = Query::update()
        .table("printers")
        .value("connection_revision", NEXT)
        .and_where(Expr::col("id").eq(PRINTER))
        .take();
    query_tx!(&mut edit, update, query_with, execute).unwrap();
    let report = [fan("fan:Late", 7)];
    let mut late = Box::pin(observe(pool, &old, instant(20), &report));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut late)
            .await
            .is_err()
    );
    edit.commit().await.unwrap();
    assert_eq!(late.await.unwrap(), None);
    assert_eq!(known(pool, &old).await.unwrap(), None);
    assert_eq!(graph(pool, inputs[0].key).await, None);
    assert_eq!(stale(pool).await.unwrap(), original);
    let new = store::connection(pool, PRINTER).await.unwrap().unwrap();
    assert_eq!(known(pool, &new).await.unwrap(), Some(Vec::new()));
    let current = observe(pool, &new, instant(30), &inputs)
        .await
        .unwrap()
        .unwrap()[0];
    assert_eq!(current.series.source, original[0].series.source);
    assert_eq!(current.series.device, original[0].series.device);
    assert_eq!(current.series.generation, NEXT.into());
    assert_eq!(current.from, instant(30));
    forget(pool, current).await.unwrap();
    forget(pool, original[0]).await.unwrap();
    forget(pool, original[0]).await.unwrap();
    assert!(stale(pool).await.unwrap().is_empty());
    assert_eq!(
        resolve(pool, PRINTER, NEXT, inputs[0].key).await.unwrap(),
        Some(current)
    );
}

#[tokio::test]
async fn removal_preserves_only_pending_retirements_until_each_exact_acknowledgment() {
    let db = Database::new().await;
    let pool = &db.pool;
    let a = printer(pool, PRINTER).await;
    let b = printer(pool, OTHER).await;
    let inputs = [fan("fan:A", 1), fan("fan:B", 2)];
    let pending = observe(pool, &a, instant(10), &inputs)
        .await
        .unwrap()
        .unwrap();
    let other = observe(pool, &b, instant(10), &inputs[..1])
        .await
        .unwrap()
        .unwrap()[0];
    assert_ne!(other.series.source, pending[0].series.source);
    assert_eq!(
        store::remove(pool.begin().await.unwrap(), PRINTER)
            .await
            .unwrap(),
        store::Removed::Yes
    );
    assert_eq!(graph(pool, inputs[0].key).await, None);
    assert_eq!(observe(pool, &a, instant(20), &inputs).await.unwrap(), None);
    let fresh = restart(pool).await;
    let mut wrong = pending[0];
    wrong.from = instant(11);
    forget(&fresh, wrong).await.unwrap();
    wrong = pending[0];
    wrong.resource = Resource::Place(PRINTER.into());
    forget(&fresh, wrong).await.unwrap();
    wrong = pending[0];
    wrong.series.source = other.series.source;
    forget(&fresh, wrong).await.unwrap();
    let outstanding = stale(&fresh).await.unwrap();
    assert_eq!(outstanding.len(), 2);
    for scope in &pending {
        assert!(outstanding.contains(scope));
    }
    forget(&fresh, pending[0]).await.unwrap();
    assert_eq!(stale(&fresh).await.unwrap(), [pending[1]]);
    forget(&fresh, pending[1]).await.unwrap();
    assert!(stale(&fresh).await.unwrap().is_empty());
    assert_eq!(known(&fresh, &b).await.unwrap(), Some(vec![other]));
    fresh.close().await;
}
