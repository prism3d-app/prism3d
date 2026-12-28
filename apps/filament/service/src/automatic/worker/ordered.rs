//! A page is a single local commit. Neither wall-clock expiry nor visit
//! reclamation may get ahead of the producer's committed prefix.

use std::{num::NonZeroU32, time::Duration};

use prism3d_contracts::observations::dryer_inputs_v1::{
    DryerInput, DryerInputCursor, DryerInputPage, DryerInputScope, DryerReplayError, EnergyKwh,
    PowerReading,
};
use sea_query::{Expr, ExprTrait, LockType, Query};
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use uuid::Uuid;

use super::{Detector, Sample, Settings, Time, record, save, store};
use crate::{
    database::{Pool, Transaction, query_tx},
    place_climate::{Inputs, dryer_scope},
};

// Keep the inventory writer bounded even after a prolonged absence.
const PAGE: NonZeroU32 = NonZeroU32::new(128).expect("positive page size");
const READ_WAIT: Duration = Duration::from_secs(5);

/// An explicit stop must remain possible even if the reader is retired.
#[derive(PartialEq)]
pub(in crate::automatic) enum Outage {
    Retry,
    Interrupt,
}

#[derive(sqlx::FromRow, PartialEq)]
pub(super) struct State {
    pub ordered_inputs: bool,
    enabled_at: Time,
    input_cursor: Option<Json<Checkpoint>>,
}

// The enclosing settings row identifies the place. Each never-reused
// assignment revision references one immutable endpoint in place_channels.
#[derive(Deserialize, Serialize, PartialEq)]
struct Checkpoint {
    version: u16,
    reader: Uuid,
    power: Uuid,
    energy: Option<Uuid>,
    from: Time,
    history: Uuid,
    timeline: Uuid,
    position: u64,
    last_input: Option<Uuid>,
}

impl Checkpoint {
    fn resume(&self, scope: DryerInputScope) -> Result<DryerInputCursor, DryerReplayError> {
        let binding = scope.binding();
        if self.power != Uuid::from(binding.power().revision)
            || self.energy != binding.energy().map(|m| m.revision.into())
            || self.from != scope.from()
        {
            return Err(DryerReplayError::WrongScope);
        }
        Ok(DryerInputCursor {
            scope,
            version: self.version,
            reader: self.reader.into(),
            history: self.history.into(),
            timeline: self.timeline.into(),
            position: self.position,
        })
    }

    fn new(page: &DryerInputPage) -> Self {
        let next = page.next();
        let binding = next.scope.binding();
        Self {
            version: next.version,
            reader: next.reader.into(),
            power: binding.power().revision.into(),
            energy: binding.energy().map(|m| m.revision.into()),
            from: next.scope.from(),
            history: next.history.into(),
            timeline: next.timeline.into(),
            position: next.position,
            last_input: page.inputs().last().map(|row| row.input.id().into()),
        }
    }
}

async fn replay(
    inputs: &Inputs,
    scope: DryerInputScope,
    checkpoint: Option<&Checkpoint>,
) -> Result<DryerInputPage, DryerReplayError> {
    // Check even a quiet stream. An off/on edit during silence is a gap,
    // not evidence that a stalled run ended in standby.
    let _capture = inputs.capture.hold(scope)?;
    let after = checkpoint.map(|saved| saved.resume(scope)).transpose()?;
    let grant = inputs.issuer.issue(scope);
    tokio::time::timeout(READ_WAIT, inputs.reader.catch_up(&grant, after, PAGE))
        .await
        .unwrap_or(Err(DryerReplayError::Unavailable))
}

struct Answer {
    scope: DryerInputScope,
    page: Result<DryerInputPage, DryerReplayError>,
    expires_through: Time,
    received: Time,
}

async fn read(inputs: &Inputs, scope: DryerInputScope, state: &State) -> Answer {
    // The port has no snapshot timestamp. A caught-up answer proves nothing
    // about commits between its snapshot and delivery.
    let started = (inputs.now)();
    let page = replay(inputs, scope, state.input_cursor.as_deref()).await;
    let received = (inputs.now)();
    Answer {
        scope,
        page,
        expires_through: std::cmp::min(started, received),
        received,
    }
}

async fn current_scope(
    db: &mut Transaction<'_>,
    place: Uuid,
    state: &State,
) -> sqlx::Result<DryerInputScope> {
    dryer_scope(db, place, state.enabled_at)
        .await?
        .ok_or(sqlx::Error::RowNotFound)
}

/// Background recovery must not reserve SQLite's only writer during replay.
/// A manual action, edit or other consumer may win during the read. Recheck
/// even failed answers against the exact locked window before using them.
pub(super) async fn scan(pool: &Pool, place: Uuid, inputs: &Inputs) -> sqlx::Result<()> {
    let mut snapshot = pool.read().await?;
    let Some(before) = store::settings(&mut snapshot, place, None).await? else {
        return Ok(());
    };
    if !before.inputs.ordered_inputs || before.input_review {
        return Ok(());
    }
    let scope = current_scope(&mut snapshot, place, &before.inputs).await?;
    snapshot.commit().await?;
    let answer = read(inputs, scope, &before.inputs).await;
    if let Err(error @ (DryerReplayError::Unavailable | DryerReplayError::Forbidden)) = answer.page
    {
        return Err(sqlx::Error::Decode(Box::new(error)));
    }
    let mut tx = pool.begin().await?;
    let Some(current) = store::settings(&mut tx, place, Some(LockType::Update)).await? else {
        return Ok(());
    };
    if current.input_review
        || current.inputs != before.inputs
        || current_scope(&mut tx, place, &current.inputs).await? != scope
    {
        return Ok(());
    }
    commit_page(&mut tx, place, current, answer, Outage::Retry).await?;
    tx.commit().await
}

pub(super) async fn apply(
    db: &mut Transaction<'_>,
    place: Uuid,
    settings: Settings,
    inputs: &Inputs,
    outage: Outage,
) -> sqlx::Result<(Detector, bool)> {
    if settings.input_review {
        return Ok((settings.detector.0, false));
    }
    let scope = current_scope(db, place, &settings.inputs).await?;
    let answer = read(inputs, scope, &settings.inputs).await;
    commit_page(db, place, settings, answer, outage).await
}

async fn commit_page(
    db: &mut Transaction<'_>,
    place: Uuid,
    settings: Settings,
    answer: Answer,
    outage: Outage,
) -> sqlx::Result<(Detector, bool)> {
    let checkpoint = settings.inputs.input_cursor.as_deref();
    let page = match answer.page {
        Ok(page) => page,
        Err(error @ (DryerReplayError::Unavailable | DryerReplayError::Forbidden))
            if outage == Outage::Retry =>
        {
            return Err(sqlx::Error::Decode(Box::new(error)));
        }
        Err(error) => {
            tracing::warn!(%place, %error, "dryer input history needs review");
            return review(db, place, settings.detector.0).await;
        }
    };
    // The owner guarantees one position per identity. The cursor consumes
    // exactly that prefix, including retries after a lost commit response.
    // Never sort late commits into an already established session.
    if page.next().scope != answer.scope
        || ambiguous(
            &page,
            checkpoint,
            settings.detector.last_observed(),
            answer.received,
        )
    {
        return review(db, place, settings.detector.0).await;
    }
    if checkpoint.is_none() || !page.inputs().is_empty() {
        acknowledge(db, place, &page).await?;
    }
    project(db, place, settings, &page, answer.expires_through).await
}

async fn project(
    db: &mut Transaction<'_>,
    place: Uuid,
    settings: Settings,
    page: &DryerInputPage,
    now: Time,
) -> sqlx::Result<(Detector, bool)> {
    let mut detector = settings.detector.0;
    for row in page.inputs() {
        if let Some(run) = detector.observe(&settings.config, &sample(row.input)) {
            record(db, place, run).await?;
        }
    }
    if !page.more() {
        let revision = page.next().scope.binding().power().revision;
        if let Some(run) = detector.expire(now, Some(revision.into())) {
            record(db, place, run).await?;
        }
    }
    save(db, place, &detector).await?;
    if let Some(through) = detector.retain_visits_since().or(detector.last_observed()) {
        query_tx!(
            db,
            Query::delete()
                .from_table("dryer_visits")
                .and_where(Expr::col("place_id").eq(place))
                .and_where(Expr::col("left_at").lte(through)),
            query_with,
            execute
        )?;
    }
    Ok((detector, page.more()))
}

fn ambiguous(
    page: &DryerInputPage,
    checkpoint: Option<&Checkpoint>,
    mut last: Option<Time>,
    now: Time,
) -> bool {
    let preceding_id = checkpoint.and_then(|saved| saved.last_input);
    for row in page.inputs() {
        let at = row.input.observed_at();
        if at > now
            || last.is_some_and(|previous| previous >= at)
            || Some(Uuid::from(row.input.id())) == preceding_id
        {
            return true;
        }
        last = Some(at);
    }
    false
}

fn sample(input: DryerInput) -> Sample {
    let binding = input.binding();
    Sample {
        at: input.observed_at(),
        meter: binding.power().revision.into(),
        watts: match input.power() {
            PowerReading::Available(watts) => Some(watts.get()),
            PowerReading::Unavailable => None,
        },
        energy_meter: binding.energy().map(|meter| meter.revision.into()),
        kwh: input.energy().map(EnergyKwh::get),
    }
}

async fn acknowledge(
    db: &mut Transaction<'_>,
    place: Uuid,
    page: &DryerInputPage,
) -> sqlx::Result<()> {
    let cursor = store::encode_json(Checkpoint::new(page))?;
    query_tx!(
        db,
        Query::update()
            .table("dryer_settings")
            .value("input_cursor", cursor)
            .and_where(Expr::col("place_id").eq(place)),
        query_with,
        execute
    )?;
    Ok(())
}

async fn review(
    db: &mut Transaction<'_>,
    place: Uuid,
    mut detector: Detector,
) -> sqlx::Result<(Detector, bool)> {
    if let Some(run) = detector.interrupt() {
        record(db, place, run).await?;
    }
    save(db, place, &detector).await?;
    query_tx!(
        db,
        Query::update()
            .table("dryer_settings")
            .value("input_review", true)
            .and_where(Expr::col("place_id").eq(place)),
        query_with,
        execute
    )?;
    crate::changes::queue_places(db, None).await?;
    Ok((detector, false))
}
