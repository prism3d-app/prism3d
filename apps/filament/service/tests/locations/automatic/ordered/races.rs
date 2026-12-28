use super::*;
use tokio::sync::Notify;

/// Hold a checked Observations snapshot after the read, before the reply.
#[derive(Default)]
pub(super) struct Barrier {
    pub ready: Notify,
    pub resume: Notify,
}

#[derive(Clone, Default)]
pub(super) struct Pause(Arc<Mutex<Option<Arc<Barrier>>>>);

impl Pause {
    pub fn arm(&self) -> Arc<Barrier> {
        let barrier = Arc::new(Barrier::default());
        *self.0.lock().unwrap() = Some(barrier.clone());
        barrier
    }

    pub async fn after_snapshot(&self) {
        let pause = self.0.lock().unwrap().take();
        if let Some(barrier) = pause {
            barrier.ready.notify_one();
            barrier.resume.notified().await;
        }
    }
}

async fn pause(rig: &Rig) -> Arc<Barrier> {
    let barrier = rig.server.pause.arm();
    *rig.server.fault.lock().unwrap() = None;
    support::advance(Duration::from_secs(1)).await;
    tokio::time::timeout(Duration::from_secs(10), barrier.ready.notified())
        .await
        .expect("the worker read the next page");
    barrier
}

#[tokio::test]
async fn a_commit_during_a_slow_reply_preserves_a_run_that_was_fresh_at_the_snapshot() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.submit(&[(-99, Some(51.), 10.), (-89, Some(45.), 10.)])
        .await;
    let barrier = pause(&rig).await;
    // This reading was not in the snapshot but is only 88 s after its tail.
    *rig.server.clock.lock().unwrap() = rig.at(1);
    rig.submit(&[(-1, Some(54.), 10.125)]).await;
    *rig.server.clock.lock().unwrap() = rig.at(3);
    barrier.resume.notify_one();
    rig.wait(3, false).await;
    let sessions = rig.sessions().await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
    assert_eq!(sessions[0]["status"], "active");
    assert_eq!(sessions[0]["started_at"], json!(rig.at(-99)));
    assert_eq!(sessions[0]["last_reading"], json!(rig.at(-1)));
}

#[tokio::test]
async fn a_stalled_background_reader_never_owns_the_inventory_writer_or_survives_disable() {
    let rig = Rig::new(false).await;
    rig.enable().await;
    rig.submit(&[(-60, Some(50.), 10.), (-50, Some(46.), 10.)])
        .await;
    let barrier = pause(&rig).await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
    tokio::time::timeout(Duration::from_secs(3), async {
        rig.bind(Capability::Temperature).await;
        expect(workshop_client("admin").delete(&rig.server.url), 204).await;
    })
    .await
    .expect("local actions do not wait for the five-second reader deadline");
    barrier.resume.notify_one();
    let result = expect(workshop_client("guest").get(&rig.server.url), 200).await;
    assert_eq!(result["config"], Value::Null);
    assert_eq!(result["sessions"], json!([]));
}

#[tokio::test]
async fn a_finish_that_loses_its_revision_while_waiting_cannot_interrupt_tracking() {
    if support::database::selected_engine() != filament_service::Engine::Postgres {
        return; // PostgreSQL exposes the row-lock wait; SQLite reserves the writer up front.
    }
    let rig = Rig::new(false).await;
    rig.enable().await;
    visits(&rig).await;
    rig.submit(&[(-65, Some(53.), 10.), (-55, Some(49.), 10.)])
        .await;
    *rig.server.fault.lock().unwrap() = None;
    rig.wait(2, false).await;
    let start = rig
        .server
        .url
        .replace("automatic-drying", "assisted-drying");
    let member = workshop_client("member");
    let activity = rig.sessions().await;
    let plan = json!({"spools":["A2222"],"target_temperature_celsius":55,"target_hours":3,
        "detected_id":activity[0]["id"]});
    let timer = expect(member.post(&start).json(&plan), 201).await;
    let finish = format!("{start}/{}/finish", timer["id"].as_str().unwrap());
    let active = rig.sessions().await;
    *rig.server.fault.lock().unwrap() = Some(DryerReplayError::Unavailable);
    let filament_service::Database::Postgres(pg) = &rig.db.pool else {
        unreachable!()
    };
    let mut worker = pg.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("select pg_backend_pid() from dryer_settings for update")
        .fetch_one(&mut *worker)
        .await
        .unwrap();
    let end = json!({"revision":active[0]["revision"],"finished_at":rig.at(-24)});
    let request = expect(member.post(finish).json(&end), 409);
    tokio::pin!(request);
    tokio::select! {
        _ = &mut request => panic!("finish did not serialize with the settings writer"),
        _ = crate::place_climate::wait_until_blocked_by(pg, pid) => (),
    }
    sqlx::query("update dryer_sessions set revision=gen_random_uuid() where active")
        .execute(&mut *worker)
        .await
        .unwrap();
    worker.commit().await.unwrap();
    assert_eq!(request.await["code"], "dryer_session_changed");
    assert_eq!(rig.checkpoint().await, (2, false));
    let after = rig.sessions().await;
    assert_eq!(after[0]["power_interrupted"], false);
    assert_eq!(after[0]["status"], "active");
}
