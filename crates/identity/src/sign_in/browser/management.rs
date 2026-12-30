//! A person manages sessions, not devices. A method label can appear on
//! multiple browsers; only the separate management ID identifies a session.

use std::collections::{BTreeSet, HashMap, hash_map::Entry};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use chrono::{DateTime, Utc};
use prism3d_host_db::{Read, query_read, query_tx};
use sea_query::{Expr, ExprTrait};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::ACTION_HEADER;
use crate::app::AppState;
use crate::browser_sessions::{Mode, management};
use crate::cookie::{Session, Way};
use crate::error::{ApiError, ApiResult};
use crate::profiles::locked_roster;
use crate::sign_in::{origin, passkey_store, permissions, session};

const CHANGED: ApiError = ApiError::CodedStatus {
    status: StatusCode::CONFLICT,
    code: "browser_list_changed",
};
const SIGNED_OUT: ApiError = ApiError::CodedStatus {
    status: StatusCode::UNAUTHORIZED,
    code: "signed_out",
};
const FRESH_SIGN_IN: ApiError = ApiError::CodedStatus {
    status: StatusCode::FORBIDDEN,
    code: "fresh_sign_in",
};

#[derive(Serialize)]
pub(super) struct Browsers {
    current: Browser,
    others: Vec<Browser>,
}

#[derive(Serialize)]
struct Browser {
    id: Uuid,
    mode: Mode,
    label: String,
    created_at: DateTime<Utc>,
    deadline: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(tag = "scope", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Selection {
    One { current: Uuid, id: Uuid },
    All { current: Uuid, ids: Vec<Uuid> },
}

impl Selection {
    fn reviewed(self, list: &Browsers) -> ApiResult<Vec<Uuid>> {
        let others: BTreeSet<_> = list.others.iter().map(|row| row.id).collect();
        match self {
            Self::One { current, id } if current == list.current.id && others.contains(&id) => {
                Ok(vec![id])
            }
            Self::All { current, ids }
                if current == list.current.id
                    && !ids.is_empty()
                    && ids.len() == others.len()
                    && ids.iter().copied().collect::<BTreeSet<_>>() == others =>
            {
                Ok(ids)
            }
            Self::One { .. } | Self::All { .. } => Err(CHANGED),
        }
    }
}

pub(super) async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<Json<Browsers>> {
    let caller = session::checked_session(&state, &headers)
        .await
        .map_err(failed)?
        .ok_or(SIGNED_OUT)?;
    Ok(Json(browsers(&state, (&state.pool).into(), &caller).await?))
}

async fn browsers(state: &AppState, mut db: Read<'_, '_>, caller: &Session) -> ApiResult<Browsers> {
    let mut current = None;
    let mut others = Vec::new();
    let mut labels = HashMap::new();
    for entry in management::candidates(db.reborrow(), caller)
        .await
        .map_err(failed)?
    {
        let id = entry.record.id;
        let mode = entry.record.mode;
        let deadline = entry.record.deadline();
        // Look up each exact credential once, even for a synced passkey.
        let label = match labels.entry(entry.record.way) {
            Entry::Occupied(found) => found.into_mut(),
            Entry::Vacant(slot) => {
                let candidate = Session::from_record(caller.installation_id, entry.record);
                slot.insert(
                    method_label(state, db.reborrow(), candidate)
                        .await
                        .map_err(failed)?,
                )
            }
        };
        let Some(label) = label else { continue };
        let row = Browser {
            id,
            mode,
            label: label.clone(),
            created_at: entry.created_at,
            deadline,
        };
        if row.id == caller.id {
            current = Some(row);
        } else {
            others.push(row);
        }
    }
    Ok(Browsers {
        current: current.ok_or(SIGNED_OUT)?,
        others,
    })
}

async fn method_label(
    state: &AppState,
    db: Read<'_, '_>,
    session: Session,
) -> sqlx::Result<Option<String>> {
    let Some(bound) = session::bind(state, session) else {
        return Ok(None);
    };
    let session = bound.session;
    let label = match session.way {
        Way::Passkey(_) => Expr::col("label"),
        Way::Linked { .. } => Expr::col("provider_name"),
        Way::Hosted { .. } => Expr::val("Prism3D Identity"),
    };
    let select = passkey_store::select_way(session.way, session.profile_id, bound.issuer)
        .clear_selects()
        .expr(label)
        .take();
    query_read!(db, select, query_scalar_with, fetch_optional)
}

pub(super) async fn revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> ApiResult<StatusCode> {
    if !origin::same_origin(&state.public_url, &headers)
        || !origin::header_is(&headers, ACTION_HEADER, "sign-out-others")
    {
        return Err(ApiError::CodedStatus {
            status: StatusCode::FORBIDDEN,
            code: "invalid_action",
        });
    }
    let mut tx = state.pool.begin_fence().await.map_err(failed)?;
    let caller = session::presented(&state, &headers, (&mut tx).into())
        .await
        .map_err(failed)?
        .ok_or(SIGNED_OUT)?
        .session;
    if !caller.recent() || !matches!(caller.way, Way::Passkey(_)) {
        return Err(FRESH_SIGN_IN);
    }
    // Serialize opposing sign-outs before holding either browser. Otherwise
    // each could hold its own session while waiting to update the other.
    let profile = locked_roster(tx.engine())
        .and_where(Expr::col("id").eq(caller.profile_id))
        .take();
    query_tx!(&mut tx, profile, query_with, execute).map_err(failed)?;
    if !permissions::hold(&mut tx, &caller, permissions::Action::ViewWorkshop)
        .await
        .map_err(failed)?
    {
        return Err(SIGNED_OUT);
    }
    let list = browsers(&state, (&mut tx).into(), &caller).await?;
    let ids = selection.reviewed(&list)?;
    if !management::revoke_others(&mut tx, &caller, &ids)
        .await
        .map_err(failed)?
    {
        return Err(CHANGED);
    }
    if !caller.recent() {
        return Err(FRESH_SIGN_IN);
    }
    tx.commit().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

fn failed(error: sqlx::Error) -> ApiError {
    ApiError::internal("manage signed-in browsers", error)
}
