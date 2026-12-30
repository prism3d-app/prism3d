//! Classify matched routes, not the URL supplied by the browser. New
//! equipment endpoints require administration until classified otherwise.
use axum::body::Body;
use axum::extract::{MatchedPath, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use futures::{TryStreamExt, stream};
use uuid::Uuid;

use crate::app::AppState;
use crate::database::{Pool, Read, Transaction};
use crate::error::{ApiError, ApiResult, internal};
use crate::permissions::{Access, Action, GrantHold, JobControl, SessionCaller};

#[cfg(test)]
mod tests;

pub(crate) async fn authorize(
    State(state): State<AppState>,
    path: MatchedPath,
    mut request: Request,
    next: Next,
) -> ApiResult<Response> {
    let actor = state
        .current(request.headers())
        .await
        .map_err(internal("equipment access"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let route = path.as_str();
    let job_picture = matches!(
        route,
        "/api/printers/{id}/finish-photo" | "/api/printers/{id}/plate-image"
    );
    let allowed = match *request.method() {
        Method::GET | Method::HEAD if job_picture => true,
        Method::GET | Method::HEAD => matches!(
            route,
            "/api/printers"
                | "/api/printer-models"
                | "/api/printers/events"
                | "/api/printers/{id}/history"
                | "/api/printers/{id}/prints/{job}/archive"
                | "/api/printers/prints"
                | "/api/printers/{id}/prints/current"
                | "/api/printers/{id}/prints/{job}"
                | "/api/printers/{id}/prints/{job}/graph"
                | "/api/printers/{id}/camera/stream"
                | "/api/printers/{id}/camera/mjpeg"
                | "/api/printers/{id}/camera/failure"
                | "/api/printers/{id}/camera/snapshot"
                | "/api/home-assistant/power/readings"
        ),
        // Each handler rechecks the specific printer before its effect.
        Method::POST => matches!(
            route,
            "/api/printers/{id}/controls" | "/api/printers/{id}/plate-cleared"
        ),
        _ => false,
    };
    if !allowed
        && !actor.is_admin()
        && !super::maintenance::user_route(request.method(), route)
        && !super::parts::user_route(request.method(), route)
    {
        return Err(ApiError::Status(StatusCode::FORBIDDEN));
    }
    // Keep the recording route out of the shared monitoring allowlist.
    let media = (job_picture || route == "/api/printers/timelapses/{id}/video").then(|| {
        (
            request.headers().clone(),
            actor.clone(),
            request.method() == Method::HEAD,
        )
    });
    request.extensions_mut().insert(actor);
    let response = next.run(request).await;
    match media {
        Some((headers, actor, head)) => saved_media(state, headers, actor, head, response).await,
        None => Ok(response),
    }
}

/// Metadata and small ranges may have waited on storage before headers.
/// The transport can also delay the first poll or any subsequent read.
async fn saved_media(
    state: AppState,
    headers: HeaderMap,
    actor: Access,
    head: bool,
    response: Response,
) -> ApiResult<Response> {
    confirm(&state, &headers, &actor).await?;
    if head || !response.status().is_success() {
        return Ok(response);
    }
    Ok(response.map(|body| {
        let delivery = (body.into_data_stream(), state, headers, actor);
        Body::from_stream(stream::try_unfold(
            delivery,
            |(mut chunks, state, headers, actor)| async move {
                let Some(bytes) = chunks.try_next().await? else {
                    return Ok::<_, axum::Error>(None);
                };
                // Fail (and drop) the stream rather than claiming a complete download.
                if confirm(&state, &headers, &actor).await.is_err() {
                    return Err(axum::Error::new("media access ended"));
                }
                Ok(Some((bytes, (chunks, state, headers, actor))))
            },
        ))
    }))
}

/// Recheck the original session and grant after waiting for protected data.
pub(super) async fn confirm(
    state: &AppState,
    headers: &HeaderMap,
    access: &Access,
) -> ApiResult<()> {
    let current = state
        .current(headers)
        .await
        .map_err(internal("recheck equipment access"))?;
    if current.as_ref() != Some(access) {
        return Err(ApiError::Status(StatusCode::UNAUTHORIZED));
    }
    Ok(())
}

/// Bound a stream's authorization lifetime, including quiet camera feeds.
pub(super) async fn revoked(state: AppState, headers: HeaderMap, access: Access) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        if confirm(&state, &headers, &access).await.is_err() {
            return;
        }
    }
}

/// Until the queue supplies a verified submitter, a User may operate
/// only a printer known to be idle or reporting a finished job.
pub(super) async fn hold_operation(
    caller: &SessionCaller,
    printer: Uuid,
    pool: &Pool,
) -> Result<Option<(Transaction<'static>, Access, GrantHold)>, sqlx::Error> {
    // Take Host's grant before reserving the Machines writer, as admin edits
    // do. The initial observation is not authorization to act on a later job.
    let job = observed_job(pool.into(), printer).await?;
    let Some((actor, grant)) = caller
        .hold(Action::Operate {
            machine: printer.into(),
            job,
        })
        .await?
    else {
        return Ok(None);
    };
    let mut tx = pool.begin().await?;
    if !actor.is_admin() && observed_job((&mut tx).into(), printer).await? != job {
        return Ok(None);
    }
    Ok(Some((tx, actor, grant)))
}

async fn observed_job(db: Read<'_, '_>, printer: Uuid) -> sqlx::Result<JobControl> {
    let state = super::store::observable_job_state(db, printer).await?;
    Ok(match state.as_deref() {
        Some("standby" | "complete" | "cancelled" | "error") => JobControl::Idle,
        _ => JobControl::Observed,
    })
}
