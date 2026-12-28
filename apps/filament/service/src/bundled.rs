//! The bundle's HTTP admission runs locally under the same Host as Machines.
//! Caddy is only an ingress and source-address hop, not an identity issuer.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::{Extension, Router};
use prism3d_host::{Host, LocalIdentity, admission};
use prism3d_identity::{
    matches_profile,
    sign_in::{self, Target},
};

use crate::{AppState, caller_address};

/// Set only by the trusted local proxy listener, never constructed from headers.
#[derive(Clone)]
pub struct ProxyIngress;

pub(super) fn routes(
    host: Host,
    identity: Arc<LocalIdentity>,
    private: Router<AppState>,
    clients: Router<AppState>,
    documents: Router<AppState>,
) -> Router<AppState> {
    private
        .route_layer(middleware::from_fn_with_state(
            (host.clone(), identity.clone(), Target::Inventory),
            authenticate,
        ))
        .merge(clients.route_layer(middleware::from_fn_with_state(
            (host.clone(), identity, Target::FilamentClients),
            authenticate,
        )))
        .merge(admission::admit_documents(host.clone(), documents))
        .route(
            "/api/filament/health",
            axum::routing::get(health).with_state(host),
        )
}

async fn health(
    State(host): State<Host>,
    proxy: Option<Extension<ProxyIngress>>,
    headers: HeaderMap,
) -> Result<&'static str, StatusCode> {
    // Direct local readiness probes have no cookie. The public path keeps the
    // same admission as other private Filament routes.
    if proxy.is_some() {
        sign_in::authorize(&host, &headers, Target::Inventory).await?;
    }
    Ok("ok")
}

async fn authenticate(
    State((host, identity, target)): State<(Host, Arc<LocalIdentity>, Target)>,
    mut request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let (caller, caller_profile) = identity
        .verified_session(request.headers())
        .await
        .map_err(|error| {
            tracing::error!(%error, "Filament caller could not be verified");
            StatusCode::INTERNAL_SERVER_ERROR
        })?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    // Resolve the route's grant after issuing the caller so the role we
    // forward is based on the later check.
    let admitted = sign_in::authorize(&host, request.headers(), target).await?;
    let profile = admitted.profile();
    if uuid::Uuid::from(caller_profile) != profile {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if !matches_profile(request.headers(), profile) {
        return Err(StatusCode::FORBIDDEN);
    }
    request.extensions_mut().insert(Arc::new(caller));
    let headers = request.headers_mut();
    headers.remove(header::COOKIE);
    headers.extend(admitted.headers());
    Ok(next.run(request).await)
}

/// Do not let a direct connection impersonate either an authenticated profile
/// or Caddy's view of a client's address.
pub(super) async fn sanitize(mut request: Request, next: Next) -> Response {
    let proxied = request.extensions().get::<ProxyIngress>().is_some();
    let headers = request.headers_mut();
    headers.remove("x-prism3d-role");
    headers.remove("x-prism3d-profile");
    if !proxied {
        headers.remove(caller_address::CLIENT_ADDRESS);
        headers.remove(caller_address::FORWARDED_FOR);
    }
    next.run(request).await
}
