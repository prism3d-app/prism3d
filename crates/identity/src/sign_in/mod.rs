//! Signing in with passkeys or configured identity providers.

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::Response;
use prism3d_host_db::{Engine, Pool, query_pool};
use sea_query::{Expr, ExprTrait, Query};
use tower_http::set_header::SetResponseHeaderLayer;

pub use crate::app::see_other;
use crate::{Host, cookie, device_codes, profiles};

mod browser;
mod devices;
mod flow;
mod hosted;
mod invitation;
mod jwks;
mod login;
mod logout;
mod origin;
pub mod pairing;
mod passkey_codes;
mod passkey_store;
mod passkeys;
mod people;
pub mod permissions;
mod preset;
mod provider;
mod provider_file;
mod relying_party;
pub(crate) mod session;
mod settings_api;
mod token_fault;

pub use cookie::Session as AuthenticatedSession;
pub use cookie::code_challenge;
pub use cookie::random_token;
pub use cookie::safe_next;
pub use jwks::{Jwks, decoding_key, select_key};
pub(crate) use passkey_store::add as add_passkey;
#[cfg(test)]
pub(crate) use passkey_store::by_credential as stored_passkey;
pub(crate) use passkey_store::{credential_ids, hold_assertion_key, hold_way, record_use};
pub(crate) use passkeys::registration_options;
pub use profiles::setup_code;
pub use provider::Provider;
pub(crate) use provider::consume_login_state;
pub use provider::public_origin;
pub use provider_file::Secrets;
pub use provider_file::read_providers;
pub use provider_file::read_providers_file;
pub(crate) use relying_party::relying_party;
pub use session::{
    Target, admit_access, admitted, authorize, authorize_session, checked_session, current_profile,
    current_session,
};
pub use token_fault::log_id_token_refusal;

/// Run once on the migrated local host, before serving. A provider removed
/// from the deployment must not revive old sessions if later restored. Keep
/// the issuer/subject mapping so the person can sign in again.
pub async fn prepare(pool: &Pool, providers: &[Provider]) -> Result<Option<String>, sqlx::Error> {
    // Generate a fresh opaque link id per row, not one id for the whole update.
    let link = match pool.engine() {
        Engine::Postgres => Expr::cust("gen_random_uuid()"),
        Engine::Sqlite => Expr::cust("randomblob(16)"),
    };
    let update = Query::update()
        .table("profile_sign_ins")
        .value("link_id", link)
        .and_where(configured_issuer(pool.engine(), &people::issuers(providers)).not())
        .take();
    query_pool!(pool, update, query_with, execute)?;
    setup_code(pool).await
}

fn configured_issuer(engine: Engine, issuers: &[String]) -> Expr {
    // Bind the set as one value, including when no issuers are configured.
    let column = Expr::col("issuer");
    match engine {
        Engine::Postgres => {
            Expr::cust_with_exprs("($1 = ANY($2))", [column, Expr::val(issuers.to_vec())])
        }
        Engine::Sqlite => Expr::cust_with_exprs(
            "(? IN (SELECT value FROM json_each(?)))",
            [column, Expr::val(serde_json::json!(issuers))],
        ),
    }
}

/// Only the local sign-in host mounts these routes. People and Settings also
/// check the actor's authority for the requested action.
pub fn routes(host: Host) -> Router {
    let exchange = hosted::routes(&host);
    routes_with_exchange(host, exchange)
}

#[cfg(test)]
pub(crate) fn hosted_fixture_routes(
    host: Host,
    http: crate::hosted_approval::ApprovalHttp,
) -> Router {
    let exchange = hosted::fixture_routes(host.clone(), http);
    routes_with_exchange(host, exchange)
}

fn routes_with_exchange(host: Host, exchange: Router<Host>) -> Router {
    let protected = settings_api::routes()
        .merge(pairing::personal_routes())
        .merge(people::routes())
        .merge(permissions::access_routes())
        .merge(devices::routes())
        .route_layer(middleware::from_fn_with_state(
            host.clone(),
            require_session,
        ));
    login::routes()
        .merge(invitation::routes())
        .merge(pairing::requester_routes())
        .merge(passkeys::routes())
        .merge(exchange)
        .merge(session::routes())
        .merge(browser::routes())
        .merge(protected)
        .route_layer(SetResponseHeaderLayer::if_not_present(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("private, no-store"),
        ))
        .with_state(host)
}

async fn require_session(
    State(host): State<Host>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if !admitted(&host, request.headers()).await? {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(request).await)
}
