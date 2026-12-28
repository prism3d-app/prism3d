//! The screens. The built web app is served when it exists; otherwise a plain fallback page.

use axum::Router;
use axum::extract::{OriginalUri, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{MethodRouter, get, get_service};
use prism3d_identity::{Host, error::ApiError, sign_in};
use tower_http::services::ServeFile;

use crate::admission::{admitted_document, login_redirect};

/// Mount only Help's home and page addresses. Help decides whether an ID
/// exists; a missing asset must never get the release document instead.
pub fn help_documents<S>(entry: MethodRouter<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    Router::new().route("/help", entry.clone()).route(
        "/help/{app}/{page}",
        entry.route_layer(middleware::from_fn(help_id)),
    )
}

async fn help_id(
    Path((app, page)): Path<(String, String)>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if !slug(&app) || !slug(&page) {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(next.run(request).await)
}

// The manifest's app ID and the kebab-case page name (ADR 0030).
fn slug(value: &str) -> bool {
    value.starts_with(|c: char| c.is_ascii_lowercase())
        && value.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

pub(crate) fn routes<S>(
    host: Host,
    printer_fallback: Option<MethodRouter<S>>,
    root: &std::path::Path,
) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    let mut documents = Router::new();
    if printer_fallback.is_some() {
        let profile = admitted_document(host.clone(), sign_in::Target::Profile);
        documents = documents
            .route("/printers/maintenance", profile.clone())
            .route("/printers/parts", profile)
            .route("/printers/timelapses", get(admin_page))
            .route("/plate-check/{id}", get(plate_check))
            .route(
                "/overlay",
                get_service(ServeFile::new(root.join("overlay.html")))
                    .layer(middleware::map_response(overlay_headers)),
            )
            .route("/automations", get(admin_page));
    }
    documents.with_state(host.clone()).route(
        "/",
        printer_fallback
            .unwrap_or_else(|| get(|| async { axum::http::StatusCode::NOT_FOUND }))
            .route_layer(middleware::from_fn_with_state(host, home)),
    )
}

// The renderer uses its fragment credential, never a workshop session.
async fn overlay_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert(
        "x-robots-tag",
        HeaderValue::from_static("noindex, nofollow"),
    );
    headers.insert("content-security-policy", HeaderValue::from_static(
        "connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ));
    response
}

pub(super) async fn admin_page(
    State(state): State<Host>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    use sign_in::permissions::{Access, current};
    match current(&state, &headers).await {
        Ok(Some(Access::Admin { .. })) => match &state.web_index {
            Some(index) => Html(index.to_string()).into_response(),
            None => StatusCode::NOT_FOUND.into_response(),
        },
        Ok(Some(Access::User { .. })) => StatusCode::FORBIDDEN.into_response(),
        Ok(None) => login_redirect(&uri),
        Err(error) => ApiError::internal("admin page access", error).into_response(),
    }
}

async fn plate_check(
    state: State<Host>,
    uri: OriginalUri,
    headers: HeaderMap,
    Path(_): Path<uuid::Uuid>,
) -> Response {
    admin_page(state, uri, headers).await
}

async fn home(State(state): State<Host>, request: Request, next: Next) -> Response {
    match sign_in::admitted(&state, request.headers()).await {
        Ok(true) => {}
        Ok(false) => return login_redirect(request.uri()),
        Err(status) => return status.into_response(),
    }
    if let Some(index) = &state.web_index {
        return Html(index.to_string()).into_response();
    }
    next.run(request).await
}

pub(super) async fn settings(
    State(state): State<Host>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    match sign_in::admitted(&state, &headers).await {
        Ok(true) => {}
        Ok(false) => return login_redirect(&uri),
        Err(status) => return status.into_response(),
    }
    if let Some(index) = &state.web_index {
        return Html(index.to_string()).into_response();
    }
    Html(settings_page()).into_response()
}

fn settings_page() -> String {
    r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Settings · Prism3D</title>
</head>
<body>
<main>
<h1>Settings</h1>
<p>Sign-in providers come from the deployment&#39;s providers file.</p>
</main>
</body>
</html>"#
        .to_string()
}
