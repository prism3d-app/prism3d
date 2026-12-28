//! The bundle selects the Host, Printers and its existing workflow routes.
//! Other releases need not build this crate or start a machine session.

use std::{path::Path, sync::Arc};

use axum::Router;
use printer_service::{Runtime, database::Pool, permissions::Action};
use prism3d_host::{Host, HostTransaction, LocalIdentity, WorkshopProfile};

/// State for the legacy bundled-only workflows. Route registration hands
/// each independently built service its own state and explicit ports.
#[derive(Clone)]
pub struct AppState {
    pub pool: Pool,
    pub printer: Runtime,
    pub identity: Arc<LocalIdentity>,
    pub public_url: String,
    /// Seals the personal Prusa account grants.
    pub settings_key: Option<Arc<crate::ai::SettingsKey>>,
    pub prusa: crate::prusa::Connector,
}

impl AppState {
    pub(crate) async fn current_profile(
        &self,
        headers: &axum::http::HeaderMap,
    ) -> Option<uuid::Uuid> {
        self.identity
            .legacy_session(headers)
            .await
            .map(|session| session.profile_id)
    }

    pub(crate) async fn recheck(
        &self,
        headers: &axum::http::HeaderMap,
        action: Action,
    ) -> Result<Option<HostTransaction<'static>>, sqlx::Error> {
        self.identity.hold_request(headers, action).await
    }
}

/// Compose the workshop with the routes from the selected Production registration.
pub fn router(
    host: Host,
    web_root: &Path,
    settings: Router,
    state: AppState,
    workshop: WorkshopProfile,
    production: Router,
) -> Router {
    // Production and Printers check admission at their own boundaries.
    let apps = prism3d_host::admission::private_routes(host.clone(), settings)
        .merge(production)
        .merge(crate::prusa::routes(&state, host.clone()).with_state(state.clone()))
        .merge(state.printer.routes());
    prism3d_host::bundle_routes(
        host,
        web_root,
        Some((workshop, state.printer.workshop_fallback())),
        apps,
    )
}
