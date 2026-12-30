//! The recipient opens a public, self-contained document. The fragment
//! never reaches this route. Only a same-origin POST checks the invitation.
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Html;
use axum::routing::get;
use axum::{Json, Router};
use prism3d_host_db::{clock, query_pool};
use sea_query::{Expr, ExprTrait, Query};
use serde::{Deserialize, Serialize};
use url::Url;

use super::{origin::same_origin, profiles, session};
use crate::Host;
use crate::error::{ApiError, ApiResult, internal};

const LANDING: &str = "/login/invite";

pub(super) fn routes() -> Router<Host> {
    Router::new().route(LANDING, get(landing).post(preview))
}

pub(super) fn link(public_url: &str, code: &str) -> Option<String> {
    let mut url = Url::parse(&super::public_origin(public_url)?).ok()?;
    url.set_path(LANDING);
    url.set_fragment(Some(code));
    Some(url.into())
}

// In particular, never redirect a fragment to a provider or into the
// authenticated application when the recipient already has a session.
async fn landing(State(host): State<Host>) -> ApiResult<Html<String>> {
    let index = host
        .login_index
        .as_deref()
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    Ok(Html(crate::pages::login_shell(index, "/", host.product)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    code: String,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Preview {
    Ready,
    SignedIn { name: String },
}

async fn preview(
    State(host): State<Host>,
    headers: HeaderMap,
    Json(input): Json<Check>,
) -> ApiResult<Json<Preview>> {
    if super::public_origin(&host.public_url).is_none() || !same_origin(&host.public_url, &headers)
    {
        return Err(ApiError::Status(StatusCode::FORBIDDEN));
    }
    if profiles::signup_code(&host.pool, &input.code, profiles::SignupKind::Invite)
        .await
        .map_err(internal("check invitation"))?
        .is_none()
    {
        return unavailable(&host, &input.code).await;
    }
    let Some(caller) = session::checked_session(&host, &headers)
        .await
        .map_err(internal("check invitation browser"))?
    else {
        return Ok(Json(Preview::Ready));
    };
    let select = Query::select()
        .column("name")
        .from("profiles")
        .and_where(Expr::col("id").eq(caller.profile_id))
        .take();
    let name = query_pool!(&host.pool, select, query_scalar_with, fetch_one)
        .map_err(internal("read current profile name"))?;
    Ok(Json(Preview::SignedIn { name }))
}

// Only distinguish expiry for a matching invitation. Used and withdrawn
// invitations have been deleted; other code purposes are never disclosed.
async fn unavailable(host: &Host, code: &str) -> ApiResult<Json<Preview>> {
    let select = Query::select()
        .column("id")
        .from("join_codes")
        .and_where(Expr::col("kind").eq("invite"))
        .and_where(Expr::col("code_hash").eq(profiles::code_hash(code)))
        .and_where(Expr::col("expires_at").lte(clock(host.pool.engine())))
        .take();
    let expired: Option<uuid::Uuid> =
        query_pool!(&host.pool, select, query_scalar_with, fetch_optional)
            .map_err(internal("check invitation expiry"))?;
    Err(ApiError::CodedStatus {
        status: StatusCode::CONFLICT,
        code: if expired.is_some() {
            "invite_expired"
        } else {
            "invite_unavailable"
        },
    })
}

#[cfg(test)]
mod tests {
    use super::link;

    #[test]
    fn links_use_only_the_configured_secure_workshop_origin() {
        for address in [
            "http://workshop.invalid",
            "https://user@workshop.invalid",
            "https://workshop.invalid/path",
            "https://workshop.invalid?key=x",
            "https://workshop.invalid/#other",
            "bad",
        ] {
            assert!(link(address, "fixture").is_none());
        }
        assert_eq!(
            link("https://workshop.invalid:8443/", "fixture").as_deref(),
            Some("https://workshop.invalid:8443/login/invite#fixture")
        );
    }
}
