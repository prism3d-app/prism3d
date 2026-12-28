//! A print graph uses the journal interval, never the card's estimated start
//! or the last day of device history. The read holds no Machines locks.

mod view;

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use chrono::Utc;
use prism3d_contracts::observations::measurements_v1::BindingScope;
use uuid::Uuid;

use super::super::prints::{Viewer, reading::ReadingQuery};
use crate::{
    app::AppState,
    error::{ApiError, ApiResult, internal},
    print_archives::{
        PrintArchives,
        selection::{Select, SelectedReading},
    },
};

const MISSING: ApiError = ApiError::Status(StatusCode::NOT_FOUND);

struct Request {
    printer: Uuid,
    job: Uuid,
    query: ReadingQuery,
}

impl Request {
    async fn resolve(&self, owner: &PrintArchives) -> ApiResult<SelectedReading> {
        owner
            .select(self.printer, Select::Graph(self.job))
            .await
            .map_err(internal("resolve print graph"))?
            .and_then(|print| print.reading(self.job, self.query.capability, self.query.channel))
            .ok_or(MISSING)
    }
}

pub(in crate::printers::http) async fn graph(
    State(state): State<AppState>,
    viewer: Viewer,
    Path((printer, job)): Path<(Uuid, Uuid)>,
    Query(query): Query<ReadingQuery>,
) -> ApiResult<Json<view::Graph>> {
    let request = Request {
        printer,
        job,
        query,
    };
    let owner = PrintArchives::new(state.pool.clone());
    let revision = state.sessions.watched_revision(printer).ok_or(MISSING)?;
    let selected = request.resolve(&owner).await?;
    if selected.scope.revision != revision.into() {
        return Err(MISSING);
    }
    let now = Utc::now();
    let interval = query.interval(&selected, now)?;
    // The owner may need the outage immediately preceding a zoomed range,
    // but never a predecessor outside this job.
    let scope = BindingScope {
        from: selected.started_at,
        until: Some(interval.end()),
        ..selected.scope
    };
    let answer = state.sessions.history().print_graph(scope, interval).await;

    // Reject an in-flight close, removal, key change or loss of authority.
    // Check even failed reads before disclosing anything about coverage.
    let _gate = state.sessions.history_fence(printer).await;
    let current = request.resolve(&owner).await;
    viewer.check(&state).await?;
    if state.sessions.watched_revision(printer) != Some(revision) || current? != selected {
        return Err(MISSING);
    }
    Ok(Json(view::Graph::new(request, interval, now, answer?)))
}
