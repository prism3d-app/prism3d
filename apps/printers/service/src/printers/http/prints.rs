//! Select a committed job before asking Observations for any reading.

mod archive;
pub(super) mod reading;

use axum::{
    Json, Router,
    extract::{FromRequestParts, Path, Query, State},
    http::{HeaderValue, StatusCode, header, request::Parts},
    middleware,
    response::Response,
    routing::get,
};
use prism3d_contracts::host::identity_v1::{Action, Caller, IdentityError};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    Sessions,
    app::AppState,
    error::{ApiError, ApiResult, internal},
    print_archives::{
        PrintArchives,
        selection::{Page, Select, Selection},
    },
};

pub(super) fn routes(sessions: &Sessions) -> Router<AppState> {
    if sessions.history().observed().is_none() {
        return Router::new();
    }
    archive::routes(sessions)
        .route("/api/printers/prints", get(list))
        .route("/api/printers/{id}/prints/current", get(current))
        .route("/api/printers/{id}/prints/{job}", get(recorded))
        .route(
            "/api/printers/{id}/prints/{job}/graph",
            get(super::graphs::print::graph),
        )
        .layer(middleware::map_response(private))
}

pub(super) async fn private(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

fn denied(error: IdentityError) -> ApiError {
    ApiError::Status(match error {
        IdentityError::NotAdmitted => StatusCode::UNAUTHORIZED,
        IdentityError::Forbidden => StatusCode::FORBIDDEN,
        IdentityError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
    })
}

// Unlike ordinary fleet monitoring, a revoked cookie must not downgrade to
// anonymous access. Recheck the *same* viewer after the Machines snapshot.
pub(super) struct Viewer(pub(super) Caller);

impl FromRequestParts<AppState> for Viewer {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let caller = state
            .identity
            .viewer(&parts.headers)
            .await
            .map_err(internal("verify print viewer"))?
            .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
        let viewer = Self(caller);
        viewer.check(state).await?;
        Ok(viewer)
    }
}

impl Viewer {
    pub(super) async fn check(&self, state: &AppState) -> ApiResult<()> {
        state
            .identity
            .authorize(&self.0, Action::ViewWorkshop)
            .await
            .map_err(denied)?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Paging {
    limit: Option<u8>,
    before: Option<i64>,
}

// A single page is a bounded fleet read, not an export of the job journal.
const PAGE_SIZE: u8 = 25;
const MAX_PAGE: u8 = 50;

async fn list(
    State(state): State<AppState>,
    viewer: Viewer,
    Query(page): Query<Paging>,
) -> ApiResult<Json<Page>> {
    let limit = page.limit.unwrap_or(PAGE_SIZE);
    if !(1..=MAX_PAGE).contains(&limit) || page.before.is_some_and(|position| position <= 0) {
        return Err(ApiError::Status(StatusCode::BAD_REQUEST));
    }
    let _gate = state.sessions.configuration().lock().await;
    let page = PrintArchives::new(state.pool.clone())
        .recent(limit, page.before)
        .await
        .map_err(internal("read print selections"))?;
    viewer.check(&state).await?;
    Ok(Json(page))
}

// Never silently substitute the current job for a caller-supplied selector.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoFilters {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CurrentQuery {
    series: Option<String>,
}

async fn current(
    State(state): State<AppState>,
    viewer: Viewer,
    Path(id): Path<Uuid>,
    Query(query): Query<CurrentQuery>,
) -> ApiResult<Json<Selection>> {
    let mut selection = select(state, viewer, id, Select::Current).await?;
    if let Some(series) = query.series {
        selection.prefer(&series);
    }
    Ok(selection)
}

async fn recorded(
    State(state): State<AppState>,
    viewer: Viewer,
    Path((id, job)): Path<(Uuid, Uuid)>,
    _: Query<NoFilters>,
) -> ApiResult<Json<Selection>> {
    select(state, viewer, id, Select::Recorded(job)).await
}

async fn select(
    state: AppState,
    viewer: Viewer,
    id: Uuid,
    job: Select,
) -> ApiResult<Json<Selection>> {
    let _gate = state.sessions.history_fence(id).await;
    let selected = PrintArchives::new(state.pool.clone())
        .select(id, job)
        .await
        .map_err(internal("select print readings"))?;
    viewer.check(&state).await?;
    selected
        .map(Json)
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::{
        Equipment,
        startup_tests::{IdentityFixture, test_runtime},
        test_database::Database,
    };

    #[tokio::test]
    async fn lost_view_permission_withholds_even_an_empty_page_or_missing_job() {
        let db = Database::new().await;
        let catalog = tempfile::tempdir().unwrap();
        let equipment = Equipment::configured(catalog.path(), "off").unwrap();
        let identity = Arc::new(IdentityFixture::default());
        let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
        // Simulate a request already admitted by the extractor. The Host
        // fixture now refuses ViewWorkshop for that caller.
        let admitted = || Viewer(identity.caller().caller);
        let page = Query(Paging {
            limit: None,
            before: None,
        });
        let result = list(State(runtime.0.clone()), admitted(), page).await;
        assert!(matches!(
            result,
            Err(ApiError::Status(StatusCode::FORBIDDEN))
        ));
        let result = select(runtime.0, admitted(), Uuid::new_v4(), Select::Current).await;
        assert!(matches!(
            result,
            Err(ApiError::Status(StatusCode::FORBIDDEN))
        ));
    }
}
