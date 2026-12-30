//! AI requests and storage (ADR 0027). Provider credentials and invoice
//! files stay with the host serving these routes.

mod ai;
mod app;

use std::sync::Arc;

use prism3d_host_db::Pool;
use prism3d_identity::{Host, error, sign_in, sign_in::permissions};

pub use ai::{Endpoints, Reach, SettingsKey, cad_routes, key_check};

fn local_state(
    host: Host,
    settings_key: Option<Arc<SettingsKey>>,
    ai_reach: Reach,
) -> app::AppState {
    app::AppState {
        pool: host.pool.clone(),
        identity: app::Identity::Local(Arc::new(host)),
        settings_key,
        ai_reach,
    }
}

/// Mount once in the host serving the profile's Settings page.
pub fn routes(host: Host, settings_key: Option<Arc<SettingsKey>>, ai_reach: Reach) -> axum::Router {
    ai::routes().with_state(local_state(host, settings_key, ai_reach))
}

/// Standalone Workspace shares provider access and CAD turns, not invoice reading or model preferences.
pub fn workspace_routes(
    host: Host,
    settings_key: Option<Arc<SettingsKey>>,
    ai_reach: Reach,
) -> axum::Router {
    let turns = cad_routes(host.clone(), settings_key.clone(), ai_reach.clone());
    ai::workspace_connections()
        .with_state(local_state(host, settings_key, ai_reach))
        .merge(turns)
}

/// Mount behind the server's ingress authentication middleware. Only its
/// `VerifiedUser` extension identifies a caller, never cookies or headers.
pub fn ingress_routes(
    pool: Pool,
    settings_key: Option<Arc<SettingsKey>>,
    ai_reach: Reach,
) -> axum::Router {
    ai::routes().with_state(app::AppState {
        pool,
        identity: app::Identity::Ingress,
        settings_key,
        ai_reach,
    })
}
