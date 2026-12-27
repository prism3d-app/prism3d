//! One policy epoch and one repeatable view for all series in an archive.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{BindingScope, Observation, TimeRange};
use sea_query::{Expr, ExprTrait, Order, Query};
use uuid::Uuid;

use super::{
    Journal, Mode, SOURCES, Store, Transaction, coverage, policy, read,
    record::{EVIDENCE, Record},
    retention, totals,
};
use crate::archive::{ArchiveError, Gap, GapReason};

pub(crate) struct Evidence {
    pub rows: Vec<Vec<Observation>>,
    pub gaps: Vec<Gap>,
}

pub(crate) struct Channel {
    pub scope: BindingScope,
    // No current registration: require a retired source and independent
    // evidence of the exact historical resource binding.
    pub registered_at: Option<DateTime<Utc>>,
}

async fn verify(tx: &mut Transaction, channel: &Channel) -> Result<(), ArchiveError> {
    let series = channel.scope.series;
    let source = Query::select()
        .column("active")
        .from(SOURCES)
        .and_where(Expr::col("source").eq(Uuid::from(series.source)))
        .and_where(Expr::col("generation").eq(Uuid::from(series.generation)))
        .take();
    let (active, journal): (Option<(bool,)>, Journal) = with_backend!(tx, |conn, builder| {
        (
            fetch!(*conn, builder, source, fetch_optional),
            fetch!(*conn, builder, totals(series), fetch_one),
        )
    });
    if active != Some((channel.registered_at.is_some(),)) || !journal.complete_through(journal.tail)
    {
        return Err(ArchiveError::Conflict);
    }
    if channel.registered_at.is_none()
        && !matches!(
            retention::registration(tx, channel.scope.into()).await?,
            Some((true, _, _))
        )
    {
        return Err(ArchiveError::Conflict);
    }
    Ok(())
}

async fn selected(
    tx: &mut Transaction,
    scope: BindingScope,
    range: TimeRange,
    remaining: &mut usize,
    gaps: &mut Vec<Gap>,
) -> Result<Vec<Observation>, ArchiveError> {
    let query = read::in_interval(
        read::samples(scope.series),
        range.start(),
        Some(range.end()),
    )
    .columns(EVIDENCE)
    .and_where(Expr::col("archive").eq(true))
    .order_by("position", Order::Asc)
    .limit(u64::try_from(*remaining)? + 1)
    .take();
    let mut rows: Vec<Record> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_all)
    });
    if rows.len() > *remaining {
        // Delivery order is not event time. A discarded tail can contain
        // late evidence anywhere in the session.
        gaps.push(Gap {
            over: range,
            reason: GapReason::Capacity,
        });
        rows.truncate(*remaining);
    }
    *remaining -= rows.len();
    let mut selected = Vec::with_capacity(rows.len());
    // Bound gap metadata even if a legacy channel is mostly zero. Late
    // arrivals mean the affected interval is not necessarily a prefix.
    let mut uncertain = None;
    for row in rows {
        let unknown = row.unknown_sign();
        let input = row.decode(scope.series).ok_or(ArchiveError::Invalid)?;
        if unknown {
            let start = input.observed_at;
            let end = start
                .checked_add_signed(chrono::TimeDelta::nanoseconds(1))
                .unwrap_or(range.end());
            let end = std::cmp::min(end, range.end());
            uncertain = Some(match uncertain {
                None => (start, end),
                Some((from, until)) => (std::cmp::min(from, start), std::cmp::max(until, end)),
            });
        } else {
            selected.push(input);
        }
    }
    if let Some((from, until)) = uncertain {
        gaps.push(Gap {
            over: TimeRange::new(from, until).ok_or(ArchiveError::Invalid)?,
            reason: GapReason::Interrupted,
        });
    }
    Ok(selected)
}

async fn controls(
    tx: &mut Transaction,
    channel: &Channel,
    span: TimeRange,
    purpose: &'static str,
    gaps: &mut Vec<Gap>,
) -> Result<(), ArchiveError> {
    // Before this registration the recorder has no sampling proof. In
    // particular a restart boundary stores false even if policy was on.
    let current = channel.registered_at.unwrap_or(span.end());
    let from = std::cmp::max(current, channel.scope.from);
    if let Some(over) = TimeRange::new(span.start(), std::cmp::min(from, span.end())) {
        gaps.push(Gap {
            over,
            reason: GapReason::Interrupted,
        });
    }
    let Some(over) = TimeRange::new(std::cmp::max(from, span.start()), span.end()) else {
        return Ok(());
    };
    let off = coverage::intervals(tx, channel.scope, over, purpose)
        .await?
        .ok_or(ArchiveError::Invalid)?;
    gaps.extend(off.into_iter().map(|gap| Gap {
        over: gap.over,
        reason: GapReason::Disabled,
    }));
    Ok(())
}

impl Store {
    pub(crate) async fn archive_inputs(
        &self,
        epoch: policy::Epoch,
        channels: &[Channel],
        range: TimeRange,
        prefix: Option<TimeRange>,
        mut remaining: usize,
    ) -> Result<Evidence, ArchiveError> {
        let mut tx = self.begin(Mode::Read).await?;
        if policy::load(&mut tx, false).await?.epoch != epoch {
            return Err(ArchiveError::Conflict);
        }
        let mut rows = Vec::new();
        let mut gaps = Vec::new();
        for channel in channels {
            verify(&mut tx, channel).await?;
            if let Some(over) = prefix {
                controls(&mut tx, channel, over, "pre_event", &mut gaps).await?;
            }
            controls(&mut tx, channel, range, "archive", &mut gaps).await?;
            rows.push(selected(&mut tx, channel.scope, range, &mut remaining, &mut gaps).await?);
        }
        tx.commit().await?;
        Ok(Evidence { rows, gaps })
    }
}
