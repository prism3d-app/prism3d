//! Release-only input to an existing assisted timer. No graph, power
//! detector, or interactive current-reading permission is involved.

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingError, SensorBindingGrant, SensorBindingSnapshot, SensorSource,
    },
    host::devices_v1::{Evidence, Sample, SourceHold, Target},
    observations::measurements_v1::{BindingScope, Capability, Finite, Quality, Reading, Series},
};
use sea_query::{Expr, ExprTrait, JoinType, LockType, OnConflict, Query};
use tokio::{sync::Mutex, task::JoinHandle};
use uuid::Uuid;

use super::{PublisherBindings, channels, unavailable};
use crate::{
    database::{Pool, Transaction, clock, query_tx},
    place_climate::projection::set_statement_timeout,
};

/// One source, one in-flight write. Await by reference: a cancelled
/// response or drain leaves the handle in the registration, not detached.
#[derive(Default)]
pub(super) struct Writes {
    closed: AtomicBool,
    pending: Mutex<Option<JoinHandle<sqlx::Result<()>>>>,
}

impl Writes {
    async fn dispatch(
        &self,
        write: impl Future<Output = sqlx::Result<()>> + Send + 'static,
    ) -> Result<(), SensorBindingError> {
        // No queue of samples holding source fences behind a stalled write.
        let mut slot = self.pending.try_lock().map_err(unavailable)?;
        if self.closed.load(Ordering::Acquire) {
            return Err(SensorBindingError::StaleSource);
        }
        if slot.as_ref().is_some_and(|task| !task.is_finished()) {
            return Err(SensorBindingError::Unavailable);
        }
        settle(&mut slot).await?;
        *slot = Some(tokio::spawn(write));
        settle(&mut slot).await
    }
}

async fn settle(slot: &mut Option<JoinHandle<sqlx::Result<()>>>) -> Result<(), SensorBindingError> {
    let Some(task) = slot.as_mut() else {
        return Ok(());
    };
    let result = task.await;
    *slot = None;
    result.map_err(unavailable)?.map_err(unavailable)
}

fn verified_series(
    registered: SensorSource,
    source: &dyn SourceHold,
    target: Target,
) -> Result<Series, SensorBindingError> {
    let series = target
        .endpoint
        .series()
        .ok_or(SensorBindingError::Forbidden)?;
    if series.capability != Capability::Temperature || series.source != registered.id {
        return Err(SensorBindingError::Forbidden);
    }
    if series.generation != registered.generation
        || !source.catalog().targets().any(|current| current == target)
    {
        return Err(SensorBindingError::StaleSource);
    }
    Ok(series)
}

impl PublisherBindings {
    /// Close temperature admission permanently and join the last write.
    /// The release must drain before dropping this source registration.
    /// Repeating an interrupted drain never reopens admission.
    ///
    /// # Errors
    /// Reports an unavailable result from a write whose caller stopped waiting.
    pub async fn retire_assisted_temperature(&self) -> Result<(), SensorBindingError> {
        self.temperature.closed.store(true, Ordering::Release);
        let mut slot = self.temperature.pending.lock().await;
        settle(&mut slot).await
    }

    /// Record a normalized sample from the trusted publisher, before publishing
    /// power and **outside** `hold_unchanged`. Pass the source fence acquired
    /// after provider I/O. Only a matching target can transfer its guard into
    /// the write; cancelling the reply cannot release it during commit.
    ///
    /// No matching active plan, changed bindings, unmeasured readings and
    /// retries are no-ops. This is neither a history nor a live-reading API.
    ///
    /// # Errors
    /// Refuses foreign registrations, wrong channels and stale source targets.
    /// A busy slot or storage failure is unavailable; retry the same evidence
    /// after rechecking authority. Retirement refuses further writes.
    pub async fn record_assisted_temperature(
        &self,
        grant: &SensorBindingGrant,
        before: &SensorBindingSnapshot,
        sample: Sample,
        source: Box<dyn SourceHold>,
    ) -> Result<(), SensorBindingError> {
        let registered = self.access.authorize_snapshot(grant, before)?;
        // A drain may still own the slot. Report retirement rather than
        // retryable backpressure, and recheck at admission under the lock.
        if self.temperature.closed.load(Ordering::Acquire) {
            return Err(SensorBindingError::StaleSource);
        }
        let series = verified_series(registered, &*source, sample.target())?;
        let Evidence::Measurement {
            reading:
                Reading::Available {
                    value,
                    quality: Quality::Measured,
                    ..
                },
            ..
        } = sample.evidence()
        else {
            return Ok(());
        };
        let scopes: Vec<_> = before
            .channels()
            .iter()
            .copied()
            .filter(|scope| scope.series == series && scope.contains(sample.observed_at()))
            .collect();
        if scopes.is_empty() || sample.observed_at() > source.now() {
            return Ok(());
        }
        let guard = source.into_publication();
        let pool = self.pool.clone();
        self.temperature
            .dispatch(async move {
                let _source = guard;
                save(pool, &scopes, sample, value).await
            })
            .await
    }
}

#[derive(sqlx::FromRow)]
struct Plan {
    #[sqlx(flatten)]
    channel: channels::Saved,
    id: Uuid,
    started_at: DateTime<Utc>,
    ordered_start_submicro: i32,
    now: DateTime<Utc>,
}

async fn save(
    pool: Pool,
    scopes: &[BindingScope],
    sample: Sample,
    value: Finite,
) -> sqlx::Result<()> {
    let mut db = pool.begin().await?;
    set_statement_timeout(&mut db).await?;
    // Serialize before the editor chooses the exclusive retirement time,
    // not just when it eventually updates the assignment row.
    super::lock_published_places(&mut db, scopes).await?;
    let mut changed = false;
    for plan in plans(&mut db, scopes).await? {
        let start = plan.started_at + TimeDelta::nanoseconds(plan.ordered_start_submicro.into());
        let at = sample.observed_at();
        let scope = plan
            .channel
            .assignment()?
            .scope()
            .ok_or(sqlx::Error::RowNotFound)?;
        if at < start || !scopes.contains(&scope) {
            continue;
        }
        // The next edit can share this database clock tick. It cannot
        // retire the channel before an already elapsed tick.
        if at >= plan.now {
            return Err(sqlx::Error::Protocol(
                "temperature ahead of inventory clock".into(),
            ));
        }
        changed |= insert(&mut db, plan.id, scope, sample, value).await?;
    }
    if changed {
        crate::changes::queue_places(&mut db, None).await?;
    }
    db.commit().await
}

/// SHARE protects both the open assignment and active timer. A rebind or
/// finish that wins first removes the joined row; if we win, completion
/// takes its peak in a subsequent statement after acquiring FOR UPDATE.
async fn plans(db: &mut Transaction<'_>, scopes: &[BindingScope]) -> sqlx::Result<Vec<Plan>> {
    let now = clock(db.engine());
    query_tx!(
        db,
        channels::open()
            .columns(channels::COLUMNS.map(|column| ("place_channels", column)))
            .columns(["id", "started_at", "ordered_start_submicro"])
            .expr_as(now, "now")
            .join(
                JoinType::InnerJoin,
                "dryer_sessions",
                Expr::col(("dryer_sessions", "place_id")).equals(("place_channels", "place_id"))
            )
            .and_where(Expr::col("active"))
            .and_where(Expr::col("ordered_start_submicro").is_not_null())
            .and_where(
                Expr::col(("place_channels", "revision"))
                    .is_in(scopes.iter().map(|scope| Uuid::from(scope.revision)))
            )
            .lock(LockType::Share),
        query_as_with,
        fetch_all
    )
}

async fn insert(
    db: &mut Transaction<'_>,
    session: Uuid,
    scope: BindingScope,
    sample: Sample,
    value: Finite,
) -> sqlx::Result<bool> {
    let at = sample.observed_at();
    // Keep candidate peaks, not a second time series. An earlier, hotter
    // measurement rules this one out for every possible finish; a later
    // one doesn't, even if it was delivered first.
    let seconds = at.timestamp();
    let nanos = i64::from(at.timestamp_subsec_nanos());
    let dominates = Query::select()
        .expr(Expr::val(1))
        .from("assisted_channel_temperatures")
        .and_where(Expr::col("session_id").eq(session))
        .and_where(Expr::col("celsius").gte(value.get()))
        .and_where(
            Expr::col("observed_seconds")
                .lt(seconds)
                .or(Expr::col("observed_seconds")
                    .eq(seconds)
                    .and(Expr::col("observed_nanos").lte(nanos))),
        )
        .take();
    let candidate = Query::select()
        .expr(Expr::val(session))
        .expr(Expr::val(Uuid::from(scope.revision)))
        .expr(Expr::val(Uuid::from(sample.id())))
        .expr(Expr::val(seconds))
        .expr(Expr::val(nanos))
        .expr(Expr::val(value.get()))
        .and_where(Expr::not_exists(dominates))
        .take();
    let result = query_tx!(
        db,
        Query::insert()
            .into_table("assisted_channel_temperatures")
            .columns([
                "session_id",
                "revision",
                "observation_id",
                "observed_seconds",
                "observed_nanos",
                "celsius"
            ])
            .select_from(candidate)
            .expect("the peak candidate supplies every temperature column")
            .on_conflict(OnConflict::new().do_nothing().to_owned()),
        query_with,
        execute
    )?;
    Ok(result.rows_affected() == 1)
}
