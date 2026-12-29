use std::path::Path;

use prism3d_contracts::snapshots_v1::{DatabaseFormat, History, OwnerAction, SnapshotKey};
use prism3d_host_db::{query_pool, query_tx};
use sea_query::{Expr, Func, Query};

use super::*;
use crate::snapshots::{HostImage, test_image};

const MACHINES: Scope = Scope::Text(Caller::Machines);
const STORAGE: Scope = Scope::Text(Caller::Storage);
const AUTOMATIONS: Scope = Scope::Automations;

// Distinct UUIDs model receipts for targets that have since been removed.
// The set includes all outcomes, not just successful notifications.
fn historical(caller: Scope, n: u64) -> Attempt {
    let id = |field: u8| {
        let mut label = [field; 9];
        label[1..].copy_from_slice(&n.to_be_bytes());
        Uuid::new_v5(&Uuid::NAMESPACE_OID, &label)
    };
    Attempt {
        caller,
        action: id(0).into(),
        destination: Destination {
            id: id(1).into(),
            revision: id(2).into(),
        },
    }
}

async fn seed(pool: &Pool, counts: [(Scope, u64); 3]) {
    let mut tx = pool.begin_fence().await.unwrap();
    for (caller, count) in counts {
        for start in (0..count).step_by(128) {
            let mut insert = Query::insert();
            insert.into_table("notification_receipts").columns([
                "caller",
                "action_id",
                "destination_id",
                "revision",
                "outcome",
            ]);
            for n in start..(start + 128).min(count) {
                let row = historical(caller, n);
                insert.values_panic([
                    caller.name().into(),
                    Uuid::from(row.action).into(),
                    Uuid::from(row.destination.id).into(),
                    Uuid::from(row.destination.revision).into(),
                    match n % 3 {
                        0 => "uncertain",
                        1 => "delivered",
                        _ => "failed",
                    }
                    .into(),
                ]);
            }
            query_tx!(&mut tx, insert, query_with, execute).unwrap();
        }
    }
    let claimed = counts
        .into_iter()
        .map(|(_, n)| i64::try_from(n).unwrap())
        .sum::<i64>();
    let counter = Query::update()
        .table("notification_ledger")
        .value("claimed", claimed)
        .take();
    query_tx!(&mut tx, counter, query_with, execute).unwrap();
    tx.commit().await.unwrap();
}

fn fresh(caller: Scope, destination: Destination) -> Attempt {
    Attempt {
        caller,
        action: Uuid::new_v4().into(),
        destination,
    }
}

fn sender(fixture: &Fixture) -> Sender {
    Sender::new(fixture.db.pool.clone(), Some(fixture.key.clone()), None)
}

async fn publish(sender: &Sender, attempt: Attempt) -> Result<Receipt, Error> {
    sender.attempt(attempt, "fixture alert", Photo::Off).await
}

async fn race(fixture: &mut Fixture, pair: [Attempt; 2]) {
    let host = sender(fixture);
    let ((first, second), ()) = tokio::join!(
        async { tokio::join!(publish(&host, pair[0]), publish(&host, pair[1])) },
        async {
            let call = fixture.receive().await;
            assert_eq!(call.body["message"], "fixture alert");
            call.reply.send(ack()).unwrap();
        }
    );
    assert!(matches!(
        (first, second),
        (Ok(Receipt::Delivered), Err(Error::LedgerFull))
            | (Err(Error::LedgerFull), Ok(Receipt::Delivered))
    ));
    let (won, lost) = if first.is_ok() {
        (pair[0], pair[1])
    } else {
        (pair[1], pair[0])
    };
    let restarted = sender(fixture);
    assert_eq!(lost.receipt(&restarted.pool).await, Ok(None));
    assert_eq!(publish(&restarted, won).await, Ok(Receipt::Delivered));
    let mut stale = won;
    stale.destination.revision = Uuid::new_v4().into();
    assert_eq!(stale.receipt(&restarted.pool).await, Err(Error::Changed));
    assert_eq!(publish(&restarted, stale).await, Err(Error::Changed));
    assert!(fixture.calls.is_empty());
}

#[tokio::test]
async fn caller_shares_are_independent_and_the_full_ledger_fits_the_real_host_image() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    seed(
        &fixture.db.pool,
        [(MACHINES, 16_383), (STORAGE, 16_384), (AUTOMATIONS, 4_095)],
    )
    .await;
    race(
        &mut fixture,
        [
            fresh(AUTOMATIONS, destination),
            fresh(AUTOMATIONS, destination),
        ],
    )
    .await;
    let host = sender(&fixture);
    for caller in [STORAGE, AUTOMATIONS] {
        assert_eq!(
            publish(&host, fresh(caller, destination)).await,
            Err(Error::LedgerFull)
        );
    }
    let (result, ()) = tokio::join!(publish(&host, fresh(MACHINES, destination)), async {
        fixture.receive().await.reply.send(ack()).unwrap();
    });
    assert_eq!(result, Ok(Receipt::Delivered));
    for caller in [MACHINES, STORAGE, AUTOMATIONS] {
        assert_eq!(
            publish(&host, fresh(caller, destination)).await,
            Err(Error::LedgerFull)
        );
        assert_eq!(
            historical(caller, 0).receipt(&host.pool).await,
            Ok(Some(Receipt::Uncertain))
        );
        assert_eq!(
            historical(caller, 1).receipt(&host.pool).await,
            Ok(Some(Receipt::Delivered))
        );
        assert_eq!(
            historical(caller, 2).receipt(&host.pool).await,
            Ok(Some(Receipt::Failed))
        );
    }
    assert!(fixture.calls.is_empty());
    let mut staging = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        staging.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let stage = staging.tempdir().unwrap();
    full_image(&host.pool, stage.path()).await;
}

async fn full_image(pool: &Pool, stage: &Path) {
    let count = Query::select()
        .expr(Func::count(Expr::col("action_id")))
        .from("notification_receipts")
        .take();
    let receipts: i64 = query_pool!(pool, count, query_scalar_with, fetch_one).unwrap();
    assert_eq!(receipts, 36_864);
    let counter = Query::select()
        .column("claimed")
        .from("notification_ledger")
        .take();
    let claimed: i64 = query_pool!(pool, counter, query_scalar_with, fetch_one).unwrap();
    assert_eq!(claimed, receipts);
    let image = test_image(
        pool,
        HostImage {
            namespace: Uuid::new_v4().into(),
            directory: stage.canonicalize().unwrap(),
            requirements: vec![],
        },
    );
    let key = SnapshotKey {
        id: Uuid::new_v4().into(),
        history: History {
            installation: Uuid::new_v4().into(),
            timeline: Uuid::new_v4().into(),
        },
    };
    let permit = image.grant(key, OwnerAction::Capture);
    let report = image.port.capture(&permit, key).await.unwrap();
    let expected = match pool {
        Pool::Postgres(_) => DatabaseFormat::PostgresExport,
        Pool::Sqlite(_) => DatabaseFormat::SqliteOnlineBackup,
    };
    assert_eq!(report.image.image.format, expected);
    let size = report.image.image.content.bytes;
    println!("{expected:?} Host image with {receipts} receipts: {size} bytes");
    assert!(size <= 64 * 1024 * 1024, "full Host image is {size} bytes");
}

#[tokio::test]
async fn an_uneven_legacy_ledger_still_serializes_the_last_global_slot() {
    let mut fixture = Fixture::start().await;
    let destination = fixture.target(None).await;
    // Simulate an older 32,768-row ledger with an uneven historical split.
    seed(
        &fixture.db.pool,
        [(MACHINES, 12_768), (STORAGE, 20_000), (AUTOMATIONS, 4_095)],
    )
    .await;
    let host = sender(&fixture);
    assert_eq!(
        publish(&host, fresh(STORAGE, destination)).await,
        Err(Error::LedgerFull)
    );
    race(
        &mut fixture,
        [
            fresh(MACHINES, destination),
            fresh(AUTOMATIONS, destination),
        ],
    )
    .await;
    assert_eq!(
        historical(STORAGE, 19_999).receipt(&host.pool).await,
        Ok(Some(Receipt::Delivered))
    );
}
