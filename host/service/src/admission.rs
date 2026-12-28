//! Trusted local ingress for release documents and standalone Filament. The
//! release chooses the gates; the app sees a verified identity, not cookies.

use std::path::Path;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{MethodRouter, get};
use prism3d_identity::ForwardedIdentity;
use prism3d_identity::cookie::open_session;
use prism3d_identity::cookie_headers::{SESSION_COOKIE, named_cookie};
use prism3d_identity::sign_in::{self, Target};
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;

use crate::Host;

/// Admit human requests and replace all incoming identity headers. The
/// signed session in extensions lets existing transaction guards recheck it.
pub fn admit_routes<S>(host: Host, target: Target, routes: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    routes.route_layer(middleware::from_fn_with_state((host, target), authenticate))
}

/// Serve a selected app's documents after admission, retaining numbered
/// redirects registered by the app and redirecting signed-out visitors.
pub fn admit_documents<S>(host: Host, routes: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    routes.route_layer(middleware::from_fn_with_state(
        (host, Target::Inventory),
        document,
    ))
}

/// Serve the selected build, or 404 when the release has no web build.
pub fn release_document<S>(host: &Host) -> MethodRouter<S>
where
    S: Clone + Send + Sync + 'static,
{
    let index = host.web_index.clone();
    get(move || async move {
        index
            .map(|html| Html(html.to_string()))
            .ok_or(StatusCode::NOT_FOUND)
    })
}

/// Serve a release document after the same admission check as its app.
pub fn admitted_document<S>(host: Host, target: Target) -> MethodRouter<S>
where
    S: Clone + Send + Sync + 'static,
{
    release_document(&host)
        .route_layer(middleware::from_fn_with_state((host, target), document))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("private, no-store"),
        ))
}

/// Check admission before a local handler reads a body. Keep the cookie for
/// the owner's permission and write checks, unlike the forwarding gate.
pub fn private_routes<S>(host: Host, routes: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    routes.route_layer(middleware::from_fn_with_state(host, private))
}

/// The public login and overlay documents are self-contained. Everything in
/// the installed release, including Help publications, requires a profile.
pub fn assets<S>(host: Host, root: &Path) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    let files = Router::new()
        .route("/", get(|| async { StatusCode::NOT_FOUND }))
        .route_service(
            "/{*path}",
            ServeDir::new(root).append_index_html_on_directories(false),
        );
    private_routes(host, files).layer(SetResponseHeaderLayer::overriding(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-store"),
    ))
}

async fn private(
    State(host): State<Host>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if !sign_in::admitted(&host, request.headers()).await? {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(request).await)
}

async fn authenticate(
    State((host, target)): State<(Host, Target)>,
    mut request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let identity = sign_in::authorize(&host, request.headers(), target).await?;
    if !prism3d_identity::matches_profile(request.headers(), identity.profile()) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let ForwardedIdentity::Admin(profile) = identity {
        // authorize checked the provider, credential and grant. Pass only
        // the session for the write fence, never the cookie or signing key.
        let session = named_cookie(request.headers(), SESSION_COOKIE)
            .and_then(|value| open_session(&host.session_key, &value))
            .filter(|session| session.profile_id == profile)
            .ok_or(StatusCode::FORBIDDEN)?;
        request.extensions_mut().insert(session);
    }
    let headers = request.headers_mut();
    headers.remove(header::COOKIE);
    headers.remove("x-prism3d-profile");
    headers.remove("x-prism3d-role");
    headers.extend(identity.headers());
    Ok(next.run(request).await)
}

async fn document(
    State((host, target)): State<(Host, Target)>,
    request: Request,
    next: Next,
) -> Response {
    match sign_in::authorize(&host, request.headers(), target).await {
        Ok(_) => next.run(request).await,
        Err(StatusCode::UNAUTHORIZED)
            if matches!(*request.method(), Method::GET | Method::HEAD) =>
        {
            login_redirect(request.uri())
        }
        Err(status) => status.into_response(),
    }
}

pub(crate) fn login_redirect(uri: &Uri) -> Response {
    let path = sign_in::safe_next(uri.path_and_query().map(|p| p.as_str()));
    sign_in::see_other(&format!("/login?next={}", urlencoding::encode(&path)), None)
}
