//! Independent capture chunks. The caller supplies owner-selected observations
//! and a stable key, never a filename or a browser-supplied Storage reference.
//! Verifying a chunk establishes neither session completeness nor read access.

mod placement;
mod publication;
mod reader;
mod recovery;
mod session;
mod wire;

pub(crate) use placement::Placements;
pub use placement::TransferPermit;
pub use publication::{ArchiveError, Archives, Published};
pub use reader::ReadLimits;
pub(crate) use recovery::Prepared;
pub(crate) use session::MAX_ENTRIES;
pub use session::{Attempt, Frame, Gap, GapReason, Outcome, Plan, Session};

use std::collections::HashSet;
use std::io::{Read, Write};

use chrono::{DateTime, TimeDelta, Utc};
use flate2::{Compression, bufread::GzDecoder, write::GzEncoder};
use prism3d_contracts::{
    observations::measurements_v1::{Observation, ObservationId, TimeRange},
    storage::objects_v1::Content,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::GraphBinding;

/// Only an explicit owner decision or a verified deadline can unlink a live archive.
#[derive(Clone, Copy)]
pub(crate) enum Expiry {
    Explicit(Uuid),
    Due(DateTime<Utc>),
    Retry,
}

/// Independent work limits, not a capture cadence or a retention policy.
/// Bound one frame by one owner replay page, the longest benchmark interval
/// and the decoded-byte ceiling used in the selective read trial.
pub const MAX_RECORDS: usize = 4096;
pub const MAX_SPAN: TimeDelta = TimeDelta::hours(1);
pub const MAX_BYTES: usize = 1024 * 1024;

/// One ordered part of an archive, scoped to exactly one binding and
/// half-open time range. Ordinals distinguish chunks even at tied timestamps.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(into = "wire::Header", try_from = "wire::Header")]
pub struct ChunkKey {
    pub archive: Uuid,
    pub ordinal: u32,
    pub binding: GraphBinding,
    pub range: TimeRange,
}

/// Private, immutable bytes ready for a Storage reservation.
pub struct Chunk {
    key: ChunkKey,
    bytes: Vec<u8>,
    content: Content,
}

#[derive(Debug, thiserror::Error)]
pub enum ChunkError {
    #[error("capture chunk compression or decompression failed")]
    Compression(#[from] std::io::Error),
    #[error("capture chunk JSON encoding or decoding failed")]
    Json(#[from] serde_json::Error),
    #[error("a capture chunk needs at least one observation")]
    Empty,
    #[error("capture chunk exceeds its work limit")]
    Limit,
    #[error("duplicate, invalid or out-of-scope observation")]
    InvalidRecord,
    #[error("capture chunk does not match its expected identity or version")]
    WrongChunk,
    #[error("capture chunk is damaged or differs from the committed content")]
    Unverified,
}

impl ChunkKey {
    fn check(self) -> Result<(), ChunkError> {
        if self.archive.is_nil() {
            return Err(ChunkError::WrongChunk);
        }
        if self.range.end() - self.range.start() > MAX_SPAN {
            return Err(ChunkError::Limit);
        }
        Ok(())
    }

    fn admit(self, row: &Observation, ids: &mut HashSet<ObservationId>) -> Result<(), ChunkError> {
        if ids.len() >= MAX_RECORDS {
            return Err(ChunkError::Limit);
        }
        if row.series != self.binding.series
            || row.observed_at < self.range.start()
            || row.observed_at >= self.range.end()
            || !ids.insert(row.id)
        {
            return Err(ChunkError::InvalidRecord);
        }
        Ok(())
    }
}

impl Chunk {
    /// Seal one independent gzip member in delivery order, including any
    /// late arrivals. A failed batch never returns a truncated prefix.
    ///
    /// # Errors
    /// Returns a typed refusal for empty, oversized or inconsistent input.
    pub fn encode(key: ChunkKey, rows: &[Observation]) -> Result<Self, ChunkError> {
        key.check()?;
        if rows.is_empty() {
            return Err(ChunkError::Empty);
        }
        if rows.len() > MAX_RECORDS {
            return Err(ChunkError::Limit);
        }
        let mut data = wire::header(key)?;
        data.push(b'\n');
        let mut ids = HashSet::with_capacity(rows.len());
        for row in rows {
            key.admit(row, &mut ids)?;
            wire::append(&mut data, row)?;
        }
        if data.len() > MAX_BYTES {
            return Err(ChunkError::Limit);
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::new(6));
        encoder.write_all(&data)?;
        let bytes = encoder.finish()?;
        Ok(Self {
            key,
            content: content(&bytes)?,
            bytes,
        })
    }

    /// Expected exact logical length and digest of the compressed Storage object.
    #[must_use]
    pub fn content(&self) -> Content {
        self.content
    }

    /// The exact expectation to journal before reserving Storage capacity.
    #[must_use]
    pub fn frame(&self) -> Frame {
        Frame {
            key: self.key,
            content: self.content,
        }
    }

    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Check against the owner's independently stored key and content.
    /// Never parse a second member or expose rows before validating the whole frame.
    ///
    /// # Errors
    /// Rejects a wrong key, failed integrity check, invalid row or exceeded budget.
    pub fn decode(
        key: ChunkKey,
        expected: Content,
        bytes: &[u8],
    ) -> Result<Vec<Observation>, ChunkError> {
        Self::decode_bounded(key, expected, bytes, MAX_BYTES).map(|(rows, _)| rows)
    }

    fn decode_bounded(
        key: ChunkKey,
        expected: Content,
        bytes: &[u8],
        remaining: usize,
    ) -> Result<(Vec<Observation>, usize), ChunkError> {
        key.check()?;
        if content(bytes)? != expected {
            return Err(ChunkError::Unverified);
        }
        let data = unpack(bytes, remaining.min(MAX_BYTES))?;
        // Include the trailing newline removed by unpack, before filtering.
        let decoded = data.len() + 1;
        let mut lines = data.split(|&byte| byte == b'\n');
        if lines.next() != Some(wire::header(key)?.as_slice()) {
            return Err(ChunkError::WrongChunk);
        }
        let mut rows = Vec::new();
        let mut ids = HashSet::new();
        for line in lines {
            let row = wire::decode(key.binding.series, line)?;
            key.admit(&row, &mut ids)?;
            rows.push(row);
        }
        if rows.is_empty() {
            return Err(ChunkError::Empty);
        }
        Ok((rows, decoded))
    }
}

fn unpack(bytes: &[u8], limit: usize) -> Result<Vec<u8>, ChunkError> {
    let mut decoder = GzDecoder::new(bytes);
    let mut data = Vec::new();
    decoder
        .by_ref()
        .take(limit as u64 + 1)
        .read_to_end(&mut data)?;
    if data.len() > limit {
        return Err(ChunkError::Limit);
    }
    if !decoder.into_inner().is_empty() || data.pop() != Some(b'\n') {
        return Err(ChunkError::Unverified);
    }
    Ok(data)
}

fn content(bytes: &[u8]) -> Result<Content, ChunkError> {
    if bytes.len() > MAX_BYTES {
        return Err(ChunkError::Limit);
    }
    Ok(Content {
        bytes: bytes.len() as u64,
        sha256: Sha256::digest(bytes).into(),
    })
}
