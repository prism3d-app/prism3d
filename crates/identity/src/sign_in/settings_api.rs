//! Admin-only view of the deployment's configured providers (ADR 0004).

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use serde::Serialize;
use uuid::Uuid;

use super::permissions::{self, Action};
use crate::app::AppState;
use crate::error::ApiResult;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/identity-providers", get(list_providers))
}

/// A provider as settings shows it: its name and protocol. Nothing about how it signs in, its
/// secret least of all, is sent.
#[derive(Serialize)]
struct ProviderView {
    id: Uuid,
    name: String,
    protocol: String,
}

async fn list_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<Vec<ProviderView>>> {
    let _guard = permissions::begin(&state, &headers, Action::Administer).await?;
    Ok(Json(
        state
            .providers
            .iter()
            .map(|provider| ProviderView {
                id: provider.id,
                name: provider.name.clone(),
                protocol: provider.protocol.clone(),
            })
            .collect(),
    ))
}
