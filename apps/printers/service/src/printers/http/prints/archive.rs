//! Select the exact closed print again after Storage I/O. An archive is
//! never a fallback for a graph, or a source of pre-print history.

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::get,
};
use chrono::{DateTime, Utc};
use prism3d_contracts::observations::archives_v1::{Gap, GapReason, ReadError, Slice};
use serde::Serialize;
use uuid::Uuid;

use super::{
    AppState, PrintArchives, Select, Sessions, Viewer, denied,
    reading::{ReadingQuery, Sample, Unit},
};
use crate::{
    error::{ApiError, ApiResult, internal},
    print_archives::{PrintRead, Reopen, TerminalPrint, selection::SelectedReading},
    printers::history::bindings::print::Reading,
};

pub(super) fn routes(sessions: &Sessions) -> Router<AppState> {
    let Some(reopen) = &sessions.history().archives else {
        return Router::new();
    };
    Router::new()
        .route("/api/printers/{id}/prints/{job}/archive", get(read))
        .layer(Extension(reopen.clone()))
}

#[derive(PartialEq, Eq)]
struct Evidence {
    selected: SelectedReading,
    terminal: TerminalPrint,
}

async fn evidence(
    owner: &PrintArchives,
    printer: Uuid,
    job: Uuid,
    query: ReadingQuery,
) -> sqlx::Result<Option<Evidence>> {
    let selected = owner
        .select(printer, Select::Recorded(job))
        .await?
        .and_then(|selection| selection.reading(job, query.capability, query.channel));
    let Some(selected) = selected else {
        return Ok(None);
    };
    let terminal = owner.terminal(job.into(), &selected.key).await?;
    Ok(terminal
        .filter(|closed| {
            closed.record.is_some()
                && closed.attempt.binding == selected.scope
                && closed.attempt.started_at == selected.started_at
                && Some(closed.ended_at) == selected.ended_at
        })
        .map(|terminal| Evidence { selected, terminal }))
}

async fn read(
    State(state): State<AppState>,
    viewer: Viewer,
    Path((printer_id, job_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ReadingQuery>,
    Extension(reopen): Extension<Arc<Reopen>>,
) -> ApiResult {
    let owner = PrintArchives::new(state.pool.clone());
    let select = async || {
        let current = evidence(&owner, printer_id, job_id, query)
            .await
            .map_err(internal("verify print archive selection"))?;
        viewer.check(&state).await?;
        current.ok_or(ApiError::Status(StatusCode::NOT_FOUND))
    };
    let original = {
        let _gate = state.sessions.history_fence(printer_id).await;
        select().await?
    };
    let range = query.interval(&original.selected, original.terminal.ended_at)?;
    let result = reopen(PrintRead {
        owner: &owner,
        identity: state.identity.as_ref(),
        caller: &viewer.0,
        terminal: original.terminal,
        key: &original.selected.key,
        range,
    })
    .await;
    // Prepare the bounded copy first. Hold the fence only for the final
    // checks, never across Storage I/O or serialization. Suppress even the
    // archive state on a changed decision.
    let response = Json(Archive {
        printer_id,
        job_id,
        channel: query.channel,
        capability: query.capability,
        unit: query.capability.into(),
        from: range.start(),
        to: range.end(),
        result: ReadingState::from_read(result)?,
    })
    .into_response();
    let _gate = state.sessions.history_fence(printer_id).await;
    if select().await? != original {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    }
    Ok(response)
}

#[derive(Serialize)]
struct Archive {
    printer_id: Uuid,
    job_id: Uuid,
    channel: Uuid,
    capability: Reading,
    unit: Unit,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    #[serde(flatten)]
    result: ReadingState,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum ReadingState {
    NotSaved,
    Pending,
    Expired,
    Unavailable,
    OverBudget,
    Verified(Recording),
    VerifiedPartial(Recording),
}

#[derive(Serialize)]
struct Recording {
    observations: Vec<Sample>,
    session_gaps: Vec<SessionGap>,
}

impl ReadingState {
    fn from_read(result: Result<Slice, ReadError>) -> ApiResult<Self> {
        let slice = match result {
            Ok(slice) => slice,
            Err(ReadError::Access(error)) => return Err(denied(error)),
            Err(ReadError::Missing) => return Ok(Self::NotSaved),
            Err(ReadError::Pending) => return Ok(Self::Pending),
            Err(ReadError::Expired) => return Ok(Self::Expired),
            Err(ReadError::Unavailable) => return Ok(Self::Unavailable),
            Err(ReadError::Limit) => return Ok(Self::OverBudget),
        };
        let recording = Recording {
            observations: slice.observations.into_iter().map(Sample::from).collect(),
            session_gaps: slice
                .session_gaps
                .into_iter()
                .map(SessionGap::from)
                .collect(),
        };
        Ok(if recording.session_gaps.is_empty() {
            Self::Verified(recording)
        } else {
            Self::VerifiedPartial(recording)
        })
    }
}

#[derive(Serialize)]
struct SessionGap {
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    #[serde(with = "Reason")]
    reason: GapReason,
}

impl From<Gap> for SessionGap {
    fn from(gap: Gap) -> Self {
        Self {
            from: gap.over.start(),
            to: gap.over.end(),
            reason: gap.reason,
        }
    }
}

#[derive(Serialize)]
#[serde(remote = "GapReason", rename_all = "snake_case")]
enum Reason {
    Disabled,
    Capacity,
    Interrupted,
    Sampled,
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism3d_contracts::observations::{
        measurements_v1::{Capability, Observation, Reading, TimeRange},
        printer_v1::series,
    };
    use serde_json::json;

    #[test]
    fn an_observed_outage_and_a_session_limit_are_separate_evidence() {
        let from = DateTime::from_timestamp(10, 0).unwrap();
        let to = DateTime::from_timestamp(20, 0).unwrap();
        let at = DateTime::from_timestamp(11, 123).unwrap();
        let id = Uuid::from_u128(1);
        let row = Observation {
            series: series(id.into(), id.into(), Capability::FanSpeed, id.into()),
            id: id.into(),
            observed_at: at,
            reading: Reading::Unavailable,
        };
        let slice = Slice {
            observations: vec![row],
            session_gaps: vec![Gap {
                over: TimeRange::new(from, to).unwrap(),
                reason: GapReason::Capacity,
            }],
        };
        assert_eq!(
            json!(ReadingState::from_read(Ok(slice)).unwrap()),
            json!({
                "state": "verified_partial",
                "observations": [{"quality": "unavailable", "at": at}],
                "session_gaps": [{"from": from, "to": to, "reason": "capacity"}]
            })
        );
    }
}
