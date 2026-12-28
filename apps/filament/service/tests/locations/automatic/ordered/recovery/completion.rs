use std::num::NonZeroU64;

use filament_service::Database;
use prism3d_contracts::filament::completions_v1::{Completion, Cursor};
use sqlx::types::Json;

use super::*;
use crate::completions::{bind, open, run, status};

const CYCLE: [(i64, Option<f64>, f64); 4] = [
    (-380, Some(50.), 2.),
    (-370, Some(50.), 2.),
    (-320, Some(0.), 2.25),
    (-300, Some(0.), 2.25),
];

#[tokio::test]
async fn failed_spool_history_rolls_back_the_cursor_and_the_whole_page_then_recovers_once() {
    let rig = Rig::new(false).await;
    let meter = rig.enable().await;
    visits(&rig).await;
    let (feed, grant) = bind(&rig.db.pool);
    let hold = run(status(id(4)));
    // Each lease sees only the prefix committed when it opened.
    let replay = || open(&feed, &grant, &hold);
    let start = replay().await.tail();
    assert_eq!(start.position, 0);

    rig.submit(&CYCLE).await;
    fail_spool_projection(&rig).await;
    let failed = replay().await;
    assert_eq!(failed.tail(), start);
    assert_eq!(failed.next(start).await, Ok(None));
    drop(failed);

    *rig.server.fault.lock().unwrap() = None;
    assert_progress(&rig, meter.revision, 4, -300).await;
    let recorded = rig.sessions().await;
    let [session] = recorded.as_array().unwrap().as_slice() else {
        panic!("expected one recovered session: {recorded}");
    };
    assert_eq!(session["status"], "recorded");
    assert_eq!(session["ended_at"], json!(rig.at(-320)));
    assert_eq!(
        session["spools"],
        json!([
            {"code": "A2222", "started_at": rig.at(-380), "ended_at": rig.at(-360)},
            {"code": "A2222", "started_at": rig.at(-345), "ended_at": rig.at(-320)}
        ])
    );
    let session_id = session["id"].as_str().unwrap().parse::<Uuid>().unwrap();
    let original = Completion {
        session: session_id.into(),
        position: NonZeroU64::MIN,
        revision: NonZeroU64::MIN,
        ended_at: rig.at(-320),
    };
    let recovered = replay().await;
    let first = Cursor {
        position: 1,
        ..start
    };
    assert_eq!(recovered.tail(), first);
    assert_eq!(recovered.next(start).await, Ok(Some(original)));
    assert_eq!(recovered.next(first).await, Ok(None));
    drop(recovered);

    // Drive the worker past a retransmitted cycle with one new idle reading.
    rig.submit(&CYCLE).await;
    rig.submit(&[(-280, Some(0.), 2.25)]).await;
    assert_progress(&rig, meter.revision, 5, -280).await;
    assert_eq!(rig.sessions().await, recorded);
    assert_eq!(replay().await.tail(), first);

    correct_and_retry(&rig, session_id, &session["revision"]).await;
    let corrected = replay().await;
    let second = Cursor {
        position: 2,
        ..start
    };
    assert_eq!(corrected.tail(), second);
    assert_eq!(corrected.next(start).await, Ok(Some(original)));
    assert_eq!(
        corrected.next(first).await,
        Ok(Some(Completion {
            position: NonZeroU64::new(2).unwrap(),
            revision: NonZeroU64::new(2).unwrap(),
            ended_at: rig.at(-325),
            ..original
        }))
    );
    assert_eq!(corrected.next(second).await, Ok(None));
    rig.peer.assert_no_commands();
}

async fn assert_progress(rig: &Rig, meter: BindingRevision, position: u64, last: i64) {
    rig.wait(position, false).await;
    let detector: Json<Value> = owner_sql!(
        &rig.db.pool,
        sqlx::query_scalar("select detector from dryer_settings"),
        fetch_one
    )
    .unwrap();
    assert_eq!(detector["last"], json!([rig.at(last), Uuid::from(meter)]));
    assert_eq!(detector["phase"], "Idle");
}

async fn fail_spool_projection(rig: &Rig) {
    let pool = &rig.db.pool;
    let (reject, restore) = match pool {
        Database::Postgres(pg) => {
            sqlx::query(
                "create function refuse_visit() returns trigger language plpgsql as
                $$ begin raise exception 'fixture'; end $$",
            )
            .execute(pg)
            .await
            .unwrap();
            (
                "create trigger refuse_visit before insert on drying_entry_spools
                for each row execute function refuse_visit()",
                "drop trigger refuse_visit on drying_entry_spools",
            )
        }
        Database::Sqlite(_) => (
            "create trigger refuse_visit before insert on drying_entry_spools
            begin select raise(abort, 'fixture'); end",
            "drop trigger refuse_visit",
        ),
    };
    owner_sql!(pool, sqlx::query(reject), execute).unwrap();
    // Drain the same page as the worker while keeping automatic retries paused.
    expect(
        workshop_client("admin")
            .delete(&rig.server.url)
            .header("x-fixture-replay", "yes"),
        500,
    )
    .await;
    assert_eq!(rig.checkpoint().await, (0, false));
    assert_eq!(rig.sessions().await, json!([]));
    let (Json(detector), no_cursor, entries, links): (Json<Value>, bool, i64, i64) = owner_sql!(
        pool,
        sqlx::query_as(
            "select detector, input_cursor is null,
                (select count(*) from drying_entries), (select count(*) from drying_entry_spools)
             from dryer_settings"
        ),
        fetch_one
    )
    .unwrap();
    assert_eq!(detector, json!({"phase": "Idle", "last": null}));
    assert!(no_cursor);
    assert_eq!((entries, links), (0, 0));
    owner_sql!(pool, sqlx::query(restore), execute).unwrap();
}

async fn correct_and_retry(rig: &Rig, session: Uuid, revision: &Value) {
    let url = format!("{}/{session}", rig.server.url);
    let edit = json!({
        "revision": revision, "started_at": rig.at(-380), "ended_at": rig.at(-325),
        "spools": [{"code": "A2222", "started_at": rig.at(-370), "ended_at": rig.at(-330)}]
    });
    let member = workshop_client("member");
    expect(member.put(&url).json(&edit), 204).await;
    expect(member.put(&url).json(&edit), 409).await;
}
