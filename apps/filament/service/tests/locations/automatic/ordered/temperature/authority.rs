use super::*;
use prism3d_contracts::host::devices_v1::{Catalog, SwitchCommand, SwitchOutcome};

#[tokio::test]
async fn reselecting_the_same_channel_cannot_reuse_a_snapshot_or_backfill_its_new_interval() {
    let rig = Rig::new(false).await;
    let old = rig.sensor(-120).await;
    let session = rig.manual_plan(-160).await;
    rig.measure(1, rig.at(-120) - TimeDelta::nanoseconds(1), reading(100.))
        .await;
    rig.measure(2, rig.at(-120), reading(45.)).await;
    let before = rig.bindings.current(&rig.source).await.unwrap();
    let change = rig
        .edit(Capability::Temperature, Some(old), true)
        .await
        .unwrap();
    let new = change.opened.unwrap().revision;
    // Shift both sides of the real re-selection together.
    owner_sql!(
        &rig.db.pool,
        |time| sqlx::query("update place_channels set retired_at=$1 where revision=$2")
            .bind(time(rig.at(-60)))
            .bind(Uuid::from(old)),
        execute
    )
    .unwrap();
    rig.assigned_from(-60).await;
    let stale = sample(
        rig.target(Capability::Temperature),
        3,
        rig.at(-50),
        reading(99.),
    );
    rig.record(&before, stale).await.unwrap();
    rig.measure(4, rig.at(-60) - TimeDelta::nanoseconds(1), reading(98.))
        .await;
    rig.only_plan(session, "active", Some(45.)).await;
    rig.measure(5, rig.at(-60), reading(49.)).await;
    assert_eq!(
        rig.witnesses().await,
        [
            (old.into(), id(2), rig.at(-120).timestamp(), 0, 45.),
            (new.into(), id(5), rig.at(-60).timestamp(), 0, 49.)
        ]
    );
    rig.edit(Capability::Temperature, Some(new), false)
        .await
        .unwrap();
    rig.measure(6, rig.at(-10), reading(90.)).await;
    let active = rig.only_plan(session, "active", Some(49.)).await;
    rig.finish_plan(&active, rig.at(-30)).await;
    rig.only_plan(session, "recorded", Some(49.)).await;
}

#[tokio::test]
async fn a_foreign_grant_or_retired_source_cannot_publish_even_to_the_same_place() {
    let rig = Rig::new(false).await;
    rig.sensor(-120).await;
    let session = rig.manual_plan(-100).await;
    let before = rig.bindings.current(&rig.source).await.unwrap();
    let target = rig.target(Capability::Temperature);
    let measured = |target| sample(target, 1, rig.at(-55), reading(80.));
    let (foreign, _) = bind_sensor_source(SensorSource {
        id: id(1),
        generation: id(3),
    });
    assert_eq!(
        rig.bindings
            .record_assisted_temperature(
                &foreign,
                &before,
                measured(target),
                rig.source_hold().await
            )
            .await,
        Err(SensorBindingError::Forbidden)
    );
    let mut changed = target;
    changed.revision = id(44);
    assert_eq!(
        rig.record(&before, measured(changed)).await,
        Err(SensorBindingError::StaleSource)
    );
    changed = target;
    changed.endpoint.generation = id(99);
    assert_eq!(
        rig.record(&before, measured(changed)).await,
        Err(SensorBindingError::StaleSource)
    );
    changed = target;
    changed.endpoint.channel.id = id(88);
    assert_eq!(
        rig.record(&before, measured(changed)).await,
        Err(SensorBindingError::StaleSource)
    );
    let watts = rig
        .peer
        .provider
        .hold(rig.target(Capability::Power).endpoint)
        .await
        .unwrap()
        .latest()
        .unwrap();
    assert_eq!(
        rig.record(&before, watts).await,
        Err(SensorBindingError::Forbidden)
    );
    rig.measure(2, rig.at(1), reading(95.)).await;
    rig.only_plan(session, "active", None).await;
    rig.db.close().await;
    assert_eq!(
        rig.record(&before, measured(target)).await,
        Err(SensorBindingError::Unavailable)
    );
}

// A replacement cannot acquire this write fence until the dispatched
// publication releases its read guard, even after its caller has gone.
struct Held {
    inner: Box<dyn SourceHold>,
    guard: tokio::sync::OwnedRwLockReadGuard<()>,
    now: DateTime<Utc>,
}

impl SourceHold for Held {
    fn catalog(&self) -> &Catalog {
        self.inner.catalog()
    }
    fn latest(&self) -> Option<Sample> {
        self.inner.latest()
    }
    fn now(&self) -> DateTime<Utc> {
        self.now
    }
    fn into_publication(self: Box<Self>) -> Box<dyn Send> {
        Box::new((self.inner.into_publication(), self.guard))
    }
    fn set_switch<'a>(self: Box<Self>, _: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome> {
        panic!("temperature evidence cannot operate the dryer")
    }
}

#[tokio::test]
async fn a_source_ahead_of_inventory_cannot_commit_evidence_past_a_possible_retirement() {
    let rig = Rig::new(false).await;
    rig.sensor(-180).await;
    let session = rig.manual_plan(-120).await;
    let before = rig.bindings.current(&rig.source).await.unwrap();
    let held = Held {
        inner: rig.source_hold().await,
        guard: Arc::new(tokio::sync::RwLock::new(())).read_owned().await,
        now: "2999-01-01T00:00:00Z".parse().unwrap(),
    };
    let future = sample(
        rig.target(Capability::Temperature),
        1,
        held.now,
        reading(97.),
    );
    assert_eq!(
        rig.bindings
            .record_assisted_temperature(&rig.source, &before, future, Box::new(held))
            .await,
        Err(SensorBindingError::Unavailable)
    );
    rig.measure(2, rig.at(-50), reading(46.)).await;
    rig.only_plan(session, "active", Some(46.)).await;
}

#[tokio::test]
async fn cancelling_the_reply_does_not_release_source_replacement_ahead_of_the_write() {
    let rig = Rig::new(false).await;
    rig.sensor(-180).await;
    let session = rig.manual_plan(-120).await;
    let before = rig.bindings.current(&rig.source).await.unwrap();
    let fence = Arc::new(tokio::sync::RwLock::new(()));
    let held = Held {
        inner: rig.source_hold().await,
        guard: fence.clone().read_owned().await,
        now: now(),
    };
    let sample = sample(
        rig.target(Capability::Temperature),
        1,
        rig.at(-60),
        reading(51.),
    );
    let mut block = rig.db.pool.begin().await.unwrap();
    if let filament_service::DatabaseTransaction::Postgres(tx) = &mut block {
        sqlx::query("select id from dryer_sessions for update")
            .execute(&mut **tx)
            .await
            .unwrap();
    }
    {
        let write =
            rig.bindings
                .record_assisted_temperature(&rig.source, &before, sample, Box::new(held));
        tokio::pin!(write);
        assert!(futures_util::poll!(write.as_mut()).is_pending());
        assert_eq!(
            rig.record(&before, sample).await,
            Err(SensorBindingError::Unavailable)
        );
    }
    assert!(fence.try_write().is_err());
    assert_eq!(
        rig.record(&before, sample).await,
        Err(SensorBindingError::Unavailable)
    );
    {
        let shutdown = rig.bindings.retire_assisted_temperature();
        tokio::pin!(shutdown);
        assert!(futures_util::poll!(shutdown.as_mut()).is_pending());
    }
    // Even cancelling shutdown cannot reopen admission or detach the write.
    assert_eq!(
        rig.record(&before, sample).await,
        Err(SensorBindingError::StaleSource)
    );
    let drain = rig.bindings.retire_assisted_temperature();
    tokio::pin!(drain);
    assert!(futures_util::poll!(drain.as_mut()).is_pending());
    assert_eq!(
        rig.record(&before, sample).await,
        Err(SensorBindingError::StaleSource)
    );
    block.commit().await.unwrap();
    drain.await.unwrap();
    let _replacement = tokio::time::timeout(Duration::from_secs(5), fence.write())
        .await
        .unwrap();
    assert_eq!(
        rig.record(&before, sample).await,
        Err(SensorBindingError::StaleSource)
    );
    rig.only_plan(session, "active", Some(51.)).await;
}
