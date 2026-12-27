//! Opt-in paired receipt sizing and exact replay, with no graph capture.

use super::*;
use chrono::TimeDelta;
use std::time::Instant;
use test_support::dryer_trace as trace;

fn inputs() -> Vec<DryerInput> {
    trace::projections()
        .map(|row| {
            let power = match row.watts {
                Some(watts) => PowerReading::Available(Watts::try_new(watts).unwrap()),
                None => PowerReading::Unavailable,
            };
            // Scatter stable IDs through the unique index, not arrival order.
            let key = u128::try_from(row.second + 1).unwrap().reverse_bits();
            DryerInput::try_new(
                pair(),
                id(key),
                DateTime::from_timestamp(1_800_000_000 + row.second, 123_456_000).unwrap(),
                power,
                row.kwh.map(|kwh| EnergyKwh::try_new(kwh).unwrap()),
            )
            .unwrap()
        })
        .collect()
}

async fn allocated(db: &Fixture, expected: i64) -> i64 {
    let (version, bytes, receipts, graphs): (String, i64, i64, i64) = match db {
        Fixture::Local(dir) => {
            let mut conn = SqliteConnectOptions::new()
                .filename(dir.path().join("owner.db"))
                .connect()
                .await
                .unwrap();
            sqlx::query_as(
                "select sqlite_version(), page_count * page_size,
                    (select count(*) from dryer_inputs), (select count(*) from observations)
                 from pragma_page_count, pragma_page_size",
            )
            .fetch_one(&mut conn)
            .await
            .unwrap()
        }
        Fixture::Server(db) => sqlx::query_as(
            "select current_setting('server_version'),
                pg_total_relation_size('dryer_streams') + pg_total_relation_size('dryer_inputs'),
                (select count(*) from dryer_inputs), (select count(*) from observations)",
        )
        .fetch_one(&db.pool)
        .await
        .unwrap(),
    };
    assert_eq!((receipts, graphs), (expected, 0));
    println!("version={version} receipts={receipts} bytes={bytes}");
    bytes
}

async fn publish(owner: &Observations, rows: &[DryerInput]) {
    let (writer, grant, held) = publisher(owner, scope(pair()));
    let mut retries = 0;
    let start = Instant::now();
    for (index, &row) in rows.iter().enumerate() {
        assert_eq!(writer.submit(&grant, &held, row).await, Ok(Committed));
        if (index + 1).is_multiple_of(60) || row.power() == PowerReading::Unavailable {
            assert_eq!(writer.submit(&grant, &held, row).await, Ok(Duplicate));
            retries += 1;
        }
    }
    println!(
        "commits={} retries={retries} write_ms={:.3}",
        rows.len(),
        start.elapsed().as_secs_f64() * 1e3
    );
}

async fn recover(owner: &Observations, mut cursor: DryerInputCursor, rows: &[DryerInput]) {
    let mut elapsed = Duration::ZERO;
    let mut pages = 0;
    for chunk in rows.chunks(256) {
        let start = Instant::now();
        let page = replay(
            owner,
            cursor.scope,
            Some(cursor),
            NonZeroU32::new(256).unwrap(),
        )
        .await
        .unwrap();
        elapsed += start.elapsed();
        assert_page(&page, cursor.scope, cursor.position, chunk);
        cursor = page.next();
        assert_eq!(page.more(), cursor.position < 6410);
        pages += 1;
    }
    let tail = replay(owner, cursor.scope, Some(cursor), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_page(&tail, cursor.scope, 6410, &[]);
    assert!(!tail.more());
    println!("pages={pages} replay_ms={:.3}", elapsed.as_secs_f64() * 1e3);
}

async fn check_expiry(db: &Fixture, owner: &Observations, rows: &[DryerInput]) {
    let full = scope(pair());
    let before = replay(owner, full, None, NonZeroU32::new(240).unwrap())
        .await
        .unwrap();
    assert_page(&before, full, 0, &rows[..240]);
    let boundary = replay(owner, full, Some(before.next()), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_page(&boundary, full, 240, &rows[240..241]);
    assert_eq!(
        rows[6409].observed_at() - rows[240].observed_at(),
        TimeDelta::hours(24)
    );
    // The owner has no scheduler yet. Move only the replay floor; exact
    // receipts are still required to answer a publisher retry.
    db.change("update dryer_streams set replay_floor = 241")
        .await;
    assert_eq!(
        replay(owner, full, Some(before.next()), NonZeroU32::MIN).await,
        Err(DryerReplayError::Expired)
    );
    let next = replay(owner, full, Some(boundary.next()), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_page(&next, full, 241, &rows[241..242]);
    let (writer, grant, held) = publisher(owner, full);
    assert_eq!(writer.submit(&grant, &held, rows[0]).await, Ok(Duplicate));
    db.change("delete from dryer_inputs where watts is null")
        .await;
    assert_eq!(
        replay(owner, full, Some(boundary.next()), NonZeroU32::MIN).await,
        Err(DryerReplayError::Gap)
    );
}

async fn trial(db: Fixture) {
    let rows = inputs();
    assert_eq!(rows.len(), 6410);
    assert_eq!(
        rows[6409].observed_at() - rows[0].observed_at(),
        TimeDelta::hours(25)
    );
    let checkpoint = {
        let owner = db.active().await;
        let baseline = allocated(&db, 0).await;
        commit(&owner, pair(), &rows[..1]).await;
        let first = replay(&owner, scope(pair()), None, NonZeroU32::MIN)
            .await
            .unwrap();
        assert_page(&first, scope(pair()), 0, &rows[..1]);
        publish(&owner, &rows[1..=5760]).await;
        let day = allocated(&db, 5761).await;
        publish(&owner, &rows[5761..]).await;
        let full = allocated(&db, 6410).await;
        println!(
            "growth_24h={} growth_25h={}",
            day - baseline,
            full - baseline
        );
        first.next()
    };
    let owner = db.open().await;
    recover(&owner, checkpoint, &rows[1..]).await;
    check_expiry(&db, &owner, &rows).await;
}

#[tokio::test]
#[ignore = "opt-in 25-hour dryer receipt and recovery measurements"]
async fn sqlite_replays_a_day_and_reconnect_burst_without_graphs() {
    trial(Fixture::Local(tempfile::tempdir().unwrap())).await;
}

#[tokio::test]
#[ignore = "opt-in 25-hour dryer receipt and recovery measurements"]
async fn postgres_replays_a_day_and_reconnect_burst_without_graphs() {
    trial(Fixture::Server(test_support::postgres().await)).await;
}
