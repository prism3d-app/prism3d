//! The state shared by sign-in routes. The host supplies its own database,
//! deployment key, public origin, configured providers and built web entry.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{StatusCode, header};
use axum::response::Response;
use prism3d_host_db::Pool;

use crate::hosted_approval::HostedApprovals;
use crate::{Provider, cookie::SessionKey};

/// Display identity only. Passkey scope always comes from the configured public origin.
#[derive(Clone, Copy)]
pub enum Product {
    Prism3D,
    Filament,
    Workspace,
}

impl Product {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Prism3D => "Prism3D",
            Self::Filament => "Filament by Prism3D",
            Self::Workspace => "Workspace by Prism3D",
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub product: Product,
    pub pool: Pool,
    /// Share one registry across all local sign-in routes and workers.
    pub grant_fences: crate::sign_in::permissions::GrantFences,
    pub session_key: Arc<SessionKey>,
    pub public_url: String,
    pub providers: Arc<Vec<Provider>>,
    /// Set only from a trusted hosted registration; local deployments do not need Identity.
    pub hosted_approvals: Option<Arc<HostedApprovals>>,
    pub http: reqwest::Client,
    /// Self-contained public entry. Never substitute the installed app manifest.
    pub login_index: Option<Arc<str>>,
    pub web_index: Option<Arc<str>>,
}

pub fn see_other(location: &str, set_cookie: Option<String>) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, location);
    if let Some(cookie) = set_cookie {
        builder = builder.header(header::SET_COOKIE, cookie);
    }
    builder.body(Body::empty()).expect("redirect")
}
