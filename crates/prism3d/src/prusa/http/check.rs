//! Verify the provider grant and read a fresh inventory outside store transactions.

use axum::http::StatusCode;
use axum::response::IntoResponse;
use uuid::Uuid;

use super::{
    AppState, Failure, accounts, enrollment::Enrollment, fleet::FleetRequest, poll, provider_error,
};
use crate::error::ApiResult;
use crate::prusa::store::{self, Accounts, Action, Check, STALE};
use crate::prusa::{
    Grant, Tokens,
    discovery::Verified,
    discovery::printers::{DetailTarget, Key, PrinterPage},
};

pub(super) enum Request<'a> {
    Fleet(FleetRequest<'a>),
    Enroll(Enrollment<'a>),
}

impl Request<'_> {
    fn selection(&self) -> Vec<Key> {
        match self {
            Self::Fleet(request) => request.selection(),
            Self::Enroll(enrollment) => enrollment.selection(),
        }
    }

    fn poll(&self) -> Option<&poll::Poll<'_>> {
        match self {
            Self::Fleet(FleetRequest::Poll(poll)) => Some(poll),
            Self::Fleet(
                FleetRequest::Discover | FleetRequest::Test(_) | FleetRequest::Refresh(..),
            )
            | Self::Enroll(_) => None,
        }
    }
}

async fn read_inventory(
    account: &Accounts<'_>,
    action: Action,
    check: Uuid,
    session: Result<Verified, Failure>,
    request: Option<&Request<'_>>,
) -> Result<Option<PrinterPage>, Failure> {
    let session = session?;
    let Some(request) = request else {
        return Ok(None);
    };
    let polling = request.poll();
    let active = |target: Option<DetailTarget>| async move {
        account.active(action.id, check).await?;
        if let Some(poll) = polling {
            return poll.active(account, action, target).await;
        }
        Ok(true)
    };
    session
        .printers(&request.selection(), active)
        .await
        .map(Some)
}

// Storage failures stop the request. Provider failures still release the
// lease and persist credential changes.
pub(super) async fn verified(
    account: &Accounts<'_>,
    saved: &store::Saved,
    check: Uuid,
    grant: &mut Grant,
) -> ApiResult<Result<Verified, Failure>> {
    match grant.ensure_current().await {
        Ok(true) => {
            // Rotation can invalidate the old credential immediately.
            // Persist the new one before a slow probe or browser disconnect.
            let tx = account
                .checked(saved, check, Some(&grant.tokens), Check::Renewed)
                .await?;
            store::commit(tx).await?;
        }
        Ok(false) => (),
        Err(error) => return Ok(Err(error)),
    }
    Ok(grant.verified_for(&saved.subject_hash).await)
}

pub(super) async fn check(
    state: &AppState,
    profile: Uuid,
    action: Action,
    request: Option<Request<'_>>,
) -> ApiResult {
    let account = accounts(state, profile, false).await?;
    let check = Uuid::new_v4();
    let saved = account.checkout(action, check).await?;
    run_check(&account, action, check, saved, request).await
}

pub(super) async fn run_check(
    account: &Accounts<'_>,
    action: Action,
    check: Uuid,
    saved: store::Saved,
    request: Option<Request<'_>>,
) -> ApiResult {
    let mut grant = account.open(&saved).ok_or(STALE)?;
    let session = verified(account, &saved, check, &mut grant).await?;
    let polling = request.as_ref().and_then(Request::poll);
    let result = read_inventory(account, action, check, session, request.as_ref()).await;
    poll::confirm_viewer(polling, account, action, check).await?;
    let success = if polling.is_some() {
        Check::Polled
    } else {
        Check::Verified
    };
    match (request, result) {
        (Some(Request::Enroll(batch)), Ok(Some(page))) => {
            batch
                .finish(account, &saved, check, page, &grant.tokens)
                .await
        }
        (Some(Request::Fleet(request)), Ok(Some(page))) => {
            let tx = account
                .checked(&saved, check, Some(&grant.tokens), success)
                .await?;
            request.finish(account, &saved, check, page, tx).await
        }
        (_, result) => {
            finish_without_inventory(account, &saved, check, &grant.tokens, success, result).await
        }
    }
}

async fn finish_without_inventory(
    account: &Accounts<'_>,
    saved: &store::Saved,
    check: Uuid,
    tokens: &Tokens,
    success: Check<'_>,
    result: Result<Option<PrinterPage>, Failure>,
) -> ApiResult {
    let tokens = (!matches!(result, Err(Failure::Reconnect))).then_some(tokens);
    let outcome = match &result {
        Ok(_) => success,
        Err(error) => Check::Failed(error),
    };
    let tx = account.checked(saved, check, tokens, outcome).await?;
    store::commit(tx).await?;
    result.map_err(provider_error)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
