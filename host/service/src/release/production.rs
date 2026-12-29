use axum::extract::{OriginalUri, Path, State, rejection::PathRejection};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use prism3d_contracts::host::identity_v1::{Action, Identity, IdentityError};
use prism3d_identity::Host;
use uuid::Uuid;

use crate::LocalIdentity;

async fn authorize(host: &Host, headers: &HeaderMap) -> Result<(), IdentityError> {
    let identity = LocalIdentity::new(host.clone());
    let (caller, _) = identity
        .verified_session(headers)
        .await
        .map_err(|error| {
            tracing::error!(%error, "could not verify the Production page session");
            IdentityError::Unavailable
        })?
        .ok_or(IdentityError::NotAdmitted)?;
    identity.authorize(&caller, Action::ViewProduction).await?;
    Ok(())
}

pub(super) async fn page(
    State(host): State<Host>,
    OriginalUri(uri): OriginalUri,
    upload: Result<Option<Path<Uuid>>, PathRejection>,
    headers: HeaderMap,
) -> Response {
    // Only the upload detail route has a path parameter. Refuse a malformed ID
    // before admission; artifact ownership is still checked by the Projects API.
    if upload.is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(index) = &host.web_index else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match authorize(&host, &headers).await {
        Ok(()) => Html(index.to_string()).into_response(),
        Err(IdentityError::NotAdmitted) => crate::admission::login_redirect(&uri),
        Err(IdentityError::Forbidden) => StatusCode::FORBIDDEN.into_response(),
        Err(IdentityError::Unavailable) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}
