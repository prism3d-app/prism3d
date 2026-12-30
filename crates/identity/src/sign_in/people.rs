//! People (ADR 0004). Only Admins may view or change another profile's grant.

use axum::Json;
use axum::Router;
use axum::extract::Path;
use axum::extract::Query as QueryParams;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::http::StatusCode;
use axum::routing::delete;
use axum::routing::get;
use axum::routing::post;
use prism3d_host_db::{Engine, Pool, now, query_pool, query_tx};
use sea_query::{Expr, ExprTrait, JoinType, Order, Query};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as StoredJson;
use sqlx::types::chrono::DateTime;
use sqlx::types::chrono::Utc;
use uuid::Uuid;

use super::cookie::Session;
use super::permissions::{self, Action};
use super::profiles::{locked_roster, new_code};
use super::session::current_session;
use crate::app::AppState;
use crate::database::{printer_ids, sqlite_expiry};
use crate::error::ApiError;
use crate::error::ApiResult;
use crate::error::internal;

#[cfg(test)]
mod tests;

const INVITE_DAYS: i32 = 7;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/people", get(people))
        .route("/api/people/{id}", delete(remove_profile))
        .route("/api/people/{id}/name", get(name))
        .route("/api/people/invites", post(create_invite))
        .route("/api/people/invites/{id}", delete(withdraw_invite))
}

#[derive(Serialize)]
struct People {
    you: Uuid,
    people: Vec<Person>,
    invites: Vec<Invite>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Person {
    id: Uuid,
    name: String,
    workshop_role: String,
    suspended: bool,
    access_version: i64,
    printer_ids: Option<StoredJson<Vec<Uuid>>>,
    /// Only the caller's own provider names, even on the Admin roster.
    sign_ins: StoredJson<Vec<String>>,
    /// The passkeys on this profile, oldest first.
    #[sqlx(skip)]
    passkeys: Vec<PasskeyView>,
}

#[derive(Serialize, sqlx::FromRow)]
struct PasskeyView {
    id: Uuid,
    #[serde(skip)]
    profile_id: Uuid,
    label: String,
    created_at: DateTime<Utc>,
    last_used_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Invite {
    id: Uuid,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
struct PeopleQuery {
    scope: Option<PeopleScope>,
}

#[derive(Deserialize)]
enum PeopleScope {
    #[serde(rename = "self")]
    Own,
}

async fn people(
    State(state): State<AppState>,
    headers: HeaderMap,
    QueryParams(query): QueryParams<PeopleQuery>,
) -> ApiResult<Json<People>> {
    let access = permissions::current(&state, &headers)
        .await
        .map_err(internal("people access"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let you = access.profile();
    let admin = query.scope.is_none() && access.allows(Action::Administer);
    let mut people = visible_people(&state.pool, you, admin)
        .await
        .map_err(internal("people"))?;
    let select = Query::select()
        .columns(["id", "profile_id", "label", "created_at", "last_used_at"])
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(you))
        .order_by("created_at", Order::Asc)
        .order_by("id", Order::Asc)
        .take();
    let passkeys: Vec<PasskeyView> =
        query_pool!(&state.pool, select, query_as_with, fetch_all).map_err(internal("passkeys"))?;
    for passkey in passkeys {
        if let Some(person) = people
            .iter_mut()
            .find(|person| person.id == passkey.profile_id)
        {
            person.passkeys.push(passkey);
        }
    }
    let select = Query::select()
        .columns(["id", "created_at", "expires_at"])
        .from("join_codes")
        .and_where(Expr::val(admin))
        .and_where(Expr::col("kind").eq("invite"))
        .and_where(Expr::col("expires_at").gt(now(state.pool.engine())))
        .order_by("created_at", Order::Asc)
        .order_by("id", Order::Asc)
        .take();
    let invites =
        query_pool!(&state.pool, select, query_as_with, fetch_all).map_err(internal("invites"))?;
    Ok(Json(People {
        you,
        people,
        invites,
    }))
}

#[derive(Serialize)]
struct Name {
    name: String,
}

/// Anyone signed in can learn what one person is called, such as who is editing
/// a file, and nothing else about them.
async fn name(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Name>> {
    permissions::current(&state, &headers)
        .await
        .map_err(internal("profile name access"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let select = Query::select()
        .column("name")
        .from("profiles")
        .and_where(Expr::col("id").eq(id))
        .take();
    let name = query_pool!(&state.pool, select, query_scalar_with, fetch_optional)
        .map_err(internal("profile name"))?
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    Ok(Json(Name { name }))
}

async fn visible_people(pool: &Pool, you: Uuid, admin: bool) -> sqlx::Result<Vec<Person>> {
    let select = Query::select()
        .columns([
            ("p", "id"),
            ("p", "name"),
            ("p", "workshop_role"),
            ("p", "suspended"),
            ("p", "access_version"),
        ])
        .expr_as(
            printer_ids(pool.engine(), ("p", "printer_ids")),
            "printer_ids",
        )
        .expr_as(provider_names(pool.engine()), "sign_ins")
        .from_as("profiles", "p")
        .join_as(
            JoinType::LeftJoin,
            "profile_sign_ins",
            "s",
            Expr::col(("s", "profile_id"))
                .eq(Expr::col(("p", "id")))
                .and(Expr::col(("s", "profile_id")).eq(you)),
        )
        .and_where(Expr::val(admin).or(Expr::col(("p", "id")).eq(you)))
        .group_by_col(("p", "id"))
        .order_by(("p", "created_at"), Order::Asc)
        .order_by(("p", "id"), Order::Asc)
        .take();
    query_pool!(pool, select, query_as_with, fetch_all)
}

fn provider_names(engine: Engine) -> Expr {
    // The outer join must yield an empty sign-in list, not a null array entry.
    let name = Expr::col(("s", "provider_name"));
    let created = Expr::col(("s", "created_at"));
    match engine {
        Engine::Postgres => Expr::cust_with_exprs(
            "coalesce(json_agg($1 ORDER BY $2) FILTER (WHERE $1 IS NOT NULL), '[]')",
            [name, created],
        ),
        Engine::Sqlite => Expr::cust_with_exprs(
            "json_group_array(? ORDER BY ?) FILTER (WHERE ? IS NOT NULL)",
            [name.clone(), created, name],
        ),
    }
}

#[derive(Serialize)]
struct NewInvite {
    id: Uuid,
    /// Shown once. Only its hash is kept.
    code: String,
    expires_at: DateTime<Utc>,
}

async fn manager(state: &AppState, headers: &HeaderMap) -> ApiResult<Session> {
    let caller = current_session(state, headers).await.ok_or(GONE)?;
    if !access_proof(state, &caller) {
        return Err(GONE);
    }
    Ok(caller)
}

/// A shared browser cannot manage access. On hosted Workshops a personal
/// browser also needs fresh direct proof.
pub(super) fn access_proof(state: &AppState, caller: &Session) -> bool {
    caller.personal() && (state.hosted_approvals.is_none() || caller.recent())
}

pub(super) const GONE: ApiError = ApiError::Status(StatusCode::FORBIDDEN);

async fn create_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<(StatusCode, Json<NewInvite>)> {
    let caller = manager(&state, &headers).await?;
    let mut change = state.pool.begin().await.map_err(internal("invite"))?;
    if !permissions::hold(&mut change, &caller, Action::Administer)
        .await
        .map_err(internal("invite"))?
        || !access_proof(&state, &caller)
    {
        return Err(GONE);
    }
    let id = Uuid::new_v4();
    let code = new_code();
    let expires_at = match change.engine() {
        Engine::Postgres => Expr::cust_with_expr(
            "CURRENT_TIMESTAMP + make_interval(days => $1)",
            Expr::val(INVITE_DAYS),
        ),
        Engine::Sqlite => sqlite_expiry(change.now(), &format!("+{INVITE_DAYS} days")),
    };
    let insert = Query::insert()
        .into_table("join_codes")
        .columns(["id", "code_hash", "kind", "expires_at", "created_by"])
        .values_panic([
            Expr::val(id),
            Expr::val(super::profiles::code_hash(&code)),
            Expr::val("invite"),
            expires_at,
            Expr::val(caller.profile_id),
        ])
        .returning_col("expires_at")
        .take();
    let expires_at =
        query_tx!(&mut change, insert, query_scalar_with, fetch_one).map_err(internal("invite"))?;
    change.commit().await.map_err(internal("invite"))?;
    Ok((
        StatusCode::CREATED,
        Json(NewInvite {
            id,
            code,
            expires_at,
        }),
    ))
}

async fn withdraw_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let caller = manager(&state, &headers).await?;
    let mut change = state
        .pool
        .begin()
        .await
        .map_err(internal("withdraw invite"))?;
    if !permissions::hold(&mut change, &caller, Action::Administer)
        .await
        .map_err(internal("withdraw invite"))?
        || !access_proof(&state, &caller)
    {
        return Err(GONE);
    }
    let delete = Query::delete()
        .from_table("join_codes")
        .and_where(Expr::col("id").eq(id))
        .and_where(Expr::col("kind").eq("invite"))
        .take();
    let withdrawn =
        query_tx!(&mut change, delete, query_with, execute).map_err(internal("withdraw invite"))?;
    change.commit().await.map_err(internal("withdraw invite"))?;
    if withdrawn.rows_affected() == 0 {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemovalReview {
    version: i64,
}

async fn remove_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    QueryParams(review): QueryParams<RemovalReview>,
) -> ApiResult<StatusCode> {
    let caller = manager(&state, &headers).await?;
    if review.version < 0 {
        return Err(ApiError::Status(StatusCode::BAD_REQUEST));
    }
    let _fence = permissions::reserve_grant_change(&state, &caller, id)
        .await
        .map_err(internal("authorize profile removal"))?
        .ok_or(GONE)?;
    // Read the reviewed grant under the same locks that serialize grant edits
    // and protect the last usable Admin. The version never authorizes the caller.
    let failed = |error| ApiError::internal("remove profile", error);
    let mut change = state.pool.begin().await.map_err(failed)?;
    let roster = locked_roster(change.engine())
        .column("access_version")
        .take();
    let everyone: Vec<(Uuid, i64)> =
        query_tx!(&mut change, roster, query_as_with, fetch_all).map_err(failed)?;
    if !permissions::hold(&mut change, &caller, Action::Administer)
        .await
        .map_err(failed)?
        || !access_proof(&state, &caller)
    {
        return Err(GONE);
    }
    let Some((_, version)) = everyone.into_iter().find(|(profile, _)| *profile == id) else {
        return Err(ApiError::Status(StatusCode::NOT_FOUND));
    };
    if version != review.version {
        return Err(ApiError::CodedStatus {
            status: StatusCode::CONFLICT,
            code: "stale_access",
        });
    }
    let passkeys = super::relying_party::relying_party(&state).is_some();
    if !permissions::can_remove(&mut change, id, passkeys, &issuers(&state.providers))
        .await
        .map_err(failed)?
    {
        return Err(ApiError::CodedStatus {
            status: StatusCode::CONFLICT,
            code: "last_admin",
        });
    }
    let delete = Query::delete()
        .from_table("profiles")
        .and_where(Expr::col("id").eq(id))
        .take();
    query_tx!(&mut change, delete, query_with, execute).map_err(failed)?;
    change.commit().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Who vouches for each provider the deployment lists, as sign-ins are linked by.
pub(super) fn issuers(providers: &[super::provider::Provider]) -> Vec<String> {
    providers
        .iter()
        .map(|provider| provider.issuer().to_string())
        .collect()
}
