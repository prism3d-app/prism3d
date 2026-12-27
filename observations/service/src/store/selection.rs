//! One policy epoch and one repeatable view for all series in an archive.

use prism3d_contracts::observations::measurements_v1::{BindingScope, Observation, TimeRange};
use sea_query::{Expr, ExprTrait, Order, Query};
use uuid::Uuid;

use super::{
    Journal, Mode, SOURCES, Store, Transaction, coverage, policy, read,
    record::{EVIDENCE, Record},
    totals,
};
use crate::archive::{ArchiveError, Gap, GapReason};

pub(crate) struct Evidence {
    pub rows: Vec<Vec<Observation>>,
    pub gaps: Vec<Gap>,
}

async fn verify(tx: &mut Transaction, scope: BindingScope) -> Result<(), ArchiveError> {
    let series = scope.series;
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
    if active != Some((true,)) || !journal.complete_through(journal.tail) {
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
    rows.into_iter()
        .map(|r| r.archive(scope.series).ok_or(ArchiveError::Invalid))
        .collect()
}

impl Store {
    pub(crate) async fn archive_inputs(
        &self,
        epoch: policy::Epoch,
        scopes: &[BindingScope],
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
        for &scope in scopes {
            verify(&mut tx, scope).await?;
            let pre = prefix.map(|over| ("pre_event", over));
            for (purpose, over) in pre.into_iter().chain([("archive", range)]) {
                let off = coverage::intervals(&mut tx, scope, over, purpose)
                    .await?
                    .ok_or(ArchiveError::Invalid)?;
                gaps.extend(off.into_iter().map(|gap| Gap {
                    over: gap.over,
                    reason: GapReason::Disabled,
                }));
            }
            rows.push(selected(&mut tx, scope, range, &mut remaining, &mut gaps).await?);
        }
        tx.commit().await?;
        Ok(Evidence { rows, gaps })
    }
}
