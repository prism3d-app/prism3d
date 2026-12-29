//! Sharing a local connection is an explicit workshop action. The private
//! connection, its labels and its camera stay private and unchanged.

use axum::Json;
use axum::extract::{State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode};
use printer_service::database::Transaction;
use prism3d_host::HostTransaction;
use serde::Deserialize;
use uuid::Uuid;

use super::{Accounts, Action, AppState, Profile, accounts};
use crate::error::{ApiError, ApiResult, internal};
use crate::printers::{NewPrinter, Protocol};
use crate::prusa::store::STALE;
use printer_service::permissions::Action as Permission;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Body {
    id: Uuid,
    account_id: Uuid,
    revision: Uuid,
    address: String,
    token: String,
    model: String,
    name: String,
    location: Option<String>,
    #[serde(default)]
    share_with_workshop: bool,
}

async fn authorize<'a>(
    state: &AppState,
    headers: &HeaderMap,
    access: &'a Accounts<'_>,
    body: &Body,
) -> ApiResult<(HostTransaction<'static>, Transaction<'a>, [u8; 32])> {
    let guard = authorize_admin(state, headers).await?;
    let mut tx = access.write().await?;
    let account = Action {
        id: body.account_id,
        revision: body.revision,
    };
    let hardware = access.binding_hardware(&mut tx, account, body.id).await?;
    Ok((guard, tx, hardware))
}

pub(super) async fn authorize_admin(
    state: &AppState,
    headers: &HeaderMap,
) -> ApiResult<HostTransaction<'static>> {
    state
        .recheck(headers, Permission::Administer)
        .await
        .map_err(internal("authorize Prusa companion setup"))?
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))
}

pub(super) fn require_sharing(allowed: bool) -> ApiResult<()> {
    if !allowed {
        return Err(ApiError::CodedRefusal {
            code: "prusa_share_required",
            reason: "Confirm sharing this printer with the workshop.",
        });
    }
    Ok(())
}

pub(super) fn normalize_address(address: &str) -> ApiResult<String> {
    Protocol::PrusaLink
        .normalize_address(address)
        .map_err(|_invalid| ApiError::CodedRefusal {
            code: "prusalink_address",
            reason: "Enter the PrusaLink host or IP address.",
        })
}

pub(super) fn require_hardware(expected: [u8; 32], actual: [u8; 32]) -> ApiResult<()> {
    if expected != actual {
        return Err(ApiError::CodedConflict {
            code: "prusa_identity_mismatch",
            reason: "PrusaLink reported a different printer. Check the address and try again.",
        });
    }
    Ok(())
}

pub(super) async fn add(
    State(state): State<AppState>,
    Profile(profile): Profile,
    headers: HeaderMap,
    request: Result<Json<Body>, JsonRejection>,
) -> ApiResult {
    let Json(body) = request
        .map_err(|_rejection| ApiError::Refused("Check the PrusaLink connection details."))?;
    require_sharing(body.share_with_workshop)?;
    let address = normalize_address(&body.address)?;
    let local = NewPrinter::prusalink(
        &address,
        &body.token,
        &body.model,
        &body.name,
        body.location.as_deref(),
    )?;
    let access = accounts(&state, profile, false).await?;
    // Release all locks before contacting the printer. An owner's role,
    // sign-in method, grant or binding may change while it answers.
    let (_, _, expected) = authorize(&state, &headers, &access, &body).await?;
    let hardware = local.verify_prusalink().await?;
    let _gate = state.printer.sessions().configuration().lock().await;
    let (_grant, tx, current) = authorize(&state, &headers, &access, &body).await?;
    if current != expected {
        return Err(STALE);
    }
    require_hardware(current, hardware)?;
    local.save_shared(&state.printer, tx, hardware).await
}
