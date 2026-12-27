//! Preserve order within each series. A late arrival can reopen an older
//! time window at a new ordinal; it must not reorder previously seen rows.

#[cfg(test)]
mod tests;

use std::collections::HashSet;

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::observations::measurements_v1::{BindingScope, Observation, TimeRange};
use uuid::Uuid;

use super::{Attempt, Sealed};
use crate::archive::{
    ArchiveError, Chunk, ChunkError, ChunkKey, MAX_ENTRIES, MAX_RECORDS, MAX_SPAN, Plan,
};

pub(super) fn encode(
    id: Uuid,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    mut plan: Plan,
    channels: Vec<(BindingScope, Vec<Observation>)>,
) -> Result<Sealed, ArchiveError> {
    // The selective-read trial favored short windows for dense prints and
    // fewer independent index entries for sparse dryer evidence.
    let span = match plan.session.attempt() {
        Attempt::Print { .. } => TimeDelta::minutes(10),
        Attempt::Drying { .. } => MAX_SPAN,
    };
    let mut chunks = Vec::new();
    for (scope, rows) in channels {
        let start = start.max(scope.from);
        let mut seen = HashSet::new();
        if rows.iter().any(|row| !seen.insert(row.id)) {
            return Err(ChunkError::InvalidRecord.into());
        }
        let mut pending = rows.as_slice();
        while let Some(first) = pending.first() {
            let range = window(start, end, first.observed_at, span)?;
            let count = pending
                .iter()
                .take(MAX_RECORDS)
                .take_while(|row| range.start() <= row.observed_at && row.observed_at < range.end())
                .count();
            let key = ChunkKey {
                archive: id,
                ordinal: u32::try_from(chunks.len())?,
                binding: scope.into(),
                range,
            };
            let (chunk, taken) = fit(key, &pending[..count])?;
            chunks.push(chunk);
            if chunks.len() > MAX_ENTRIES {
                return Err(ChunkError::Limit.into());
            }
            pending = &pending[taken..];
        }
    }
    plan.frames = chunks.iter().map(Chunk::frame).collect();
    plan.check()?;
    Ok(Sealed { plan, chunks })
}

fn window(
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    at: DateTime<Utc>,
    span: TimeDelta,
) -> Result<TimeRange, ChunkError> {
    let seconds = (at - start).num_seconds();
    let offset = seconds - seconds.rem_euclid(span.num_seconds());
    let from = start
        .checked_add_signed(TimeDelta::seconds(offset))
        .ok_or(ChunkError::InvalidRecord)?;
    let until = from.checked_add_signed(span).unwrap_or(end).min(end);
    TimeRange::new(from, until).ok_or(ChunkError::InvalidRecord)
}

fn fit(key: ChunkKey, mut rows: &[Observation]) -> Result<(Chunk, usize), ChunkError> {
    loop {
        match Chunk::encode(key, rows) {
            Err(ChunkError::Limit) if rows.len() > 1 => rows = &rows[..rows.len() / 2],
            result => return Ok((result?, rows.len())),
        }
    }
}
