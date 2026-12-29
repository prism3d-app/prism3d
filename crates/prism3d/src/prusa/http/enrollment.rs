//! The review authorizes one batch. Companion probes run before its write;
//! cloud bindings, new workshop connections and cameras commit together.

use std::net::Ipv4Addr;

use axum::Json;
use axum::extract::{State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use printer_service::{NewPrinter, NewPrusaLinkSession, SharedCamera};
use serde::Deserialize;
use uuid::Uuid;

use super::{AppState, Profile, check, fleet, local, provider_error};
use crate::error::{ApiError, ApiResult};
use crate::prusa::Tokens;
use crate::prusa::discovery::printers::{Key, Printer, PrinterPage};
use crate::prusa::store::{Accounts, Action, Check, Saved, buddy_address, fleet::Change};

const REVIEW_CHANGED: ApiError = ApiError::CodedConflict {
    code: "prusa_review_changed",
    reason: "The reviewed printer or workshop match changed. Test the selection again.",
};
const INVALID_ENROLLMENT: ApiError = ApiError::CodedRefusal {
    code: "prusa_enrollment_invalid",
    reason: "Check the enrollment details and try again.",
};
const EXISTING_MATCH: ApiError = ApiError::CodedConflict {
    code: "prusa_local_already_shared",
    reason: "This printer already has a workshop connection. Review the match without adding another.",
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Draft {
    id: String,
    organization_id: Option<String>,
    proof: String,
    local_id: Option<Uuid>,
    name: String,
    location: Option<String>,
    local: Option<LocalDraft>,
    buddy_camera: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LocalDraft {
    address: String,
    token: String,
    model: String,
    name: String,
    location: Option<String>,
    #[serde(default)]
    share_with_workshop: bool,
    camera: Option<String>,
}

impl Draft {
    fn key(&self) -> Key {
        Key {
            id: self.id.clone(),
            organization_id: self.organization_id.clone(),
        }
    }

    fn normalize(&mut self) -> ApiResult<()> {
        fleet::normalize(&mut self.name, &mut self.location)?;
        if let Some(local) = &mut self.local {
            local::require_sharing(local.share_with_workshop)?;
            local.address = local::normalize_address(&local.address)?;
        }
        Ok(())
    }

    fn companion(&self) -> ApiResult<Companion<'_>> {
        match (&self.local, &self.buddy_camera) {
            (None, None) => Ok(Companion::None),
            (None, Some(buddy)) => {
                let ip = buddy_address(buddy).ok_or(ApiError::CodedRefusal {
                    code: "prusa_buddy_camera",
                    reason: "Enter a private IPv4 address for Buddy3D.",
                })?;
                Ok(Companion::Buddy(ip))
            }
            (Some(_), Some(_)) => Err(ApiError::CodedRefusal {
                code: "prusa_camera_scope",
                reason: "Choose either a private Buddy3D camera or a shared camera with PrusaLink.",
            }),
            (Some(_), None) if self.local_id.is_some() => Err(EXISTING_MATCH),
            (Some(local), None) => Ok(Companion::Local {
                printer: NewPrinter::prusalink(
                    &local.address,
                    &local.token,
                    &local.model,
                    &local.name,
                    local.location.as_deref(),
                )?,
                camera: local
                    .camera
                    .as_deref()
                    .map(SharedCamera::parse)
                    .transpose()?,
            }),
        }
    }

    fn review<'a>(
        &self,
        account: &Accounts<'_>,
        action: Action,
        page: &'a PrinterPage,
    ) -> ApiResult<&'a Printer> {
        let printer = page
            .find(&self.key())
            .filter(|p| fleet::status(Some(p)) == "passed")
            .ok_or(REVIEW_CHANGED)?;
        account.require_proof(action, printer, &self.proof)?;
        if self.local_id != printer.local.as_ref().map(|m| m.id) {
            return Err(REVIEW_CHANGED);
        }
        Ok(printer)
    }
}

enum Companion<'a> {
    None,
    Buddy(Ipv4Addr),
    Local {
        printer: NewPrinter<'a>,
        camera: Option<SharedCamera>,
    },
}

struct Selection<'a> {
    draft: &'a Draft,
    companion: Companion<'a>,
}

struct VerifiedSelection<'a> {
    draft: &'a Draft,
    buddy: Option<Ipv4Addr>,
    local: Option<VerifiedLocal<'a>>,
}

struct VerifiedLocal<'a> {
    printer: NewPrinter<'a>,
    hardware: [u8; 32],
    camera: Option<SharedCamera>,
}

impl<'a> Selection<'a> {
    async fn verify(
        self,
        account: &Accounts<'_>,
        action: Action,
        check: Uuid,
        page: &PrinterPage,
    ) -> ApiResult<VerifiedSelection<'a>> {
        let mut confirmed = VerifiedSelection {
            draft: self.draft,
            buddy: None,
            local: None,
        };
        match self.companion {
            Companion::None => {}
            Companion::Buddy(ip) => confirmed.buddy = Some(ip),
            Companion::Local { printer, camera } => {
                // Only a proof for an unmatched selection permits a new probe.
                // Recheck the proof, including current workshop matches, under lock before save.
                let expected = self.draft.review(account, action, page)?.hardware.ok_or(
                    ApiError::CodedConflict {
                        code: "prusa_cloud_identity_missing",
                        reason: "Prusa Connect did not report a verified serial number. Check the printer and test again.",
                    },
                )?;
                account
                    .active(action.id, check)
                    .await
                    .map_err(provider_error)?;
                let hardware = printer.verify_prusalink().await?;
                local::require_hardware(expected, hardware)?;
                confirmed.local = Some(VerifiedLocal {
                    printer,
                    hardware,
                    camera,
                });
            }
        }
        Ok(confirmed)
    }
}

pub(super) async fn enroll(
    State(state): State<AppState>,
    Profile(profile): Profile,
    headers: HeaderMap,
    request: Result<Json<fleet::Batch<Draft>>, JsonRejection>,
) -> ApiResult {
    let Json(mut batch) = request.map_err(|invalid| match invalid.status() {
        StatusCode::UNPROCESSABLE_ENTITY => INVALID_ENROLLMENT,
        status => ApiError::Status(status),
    })?;
    fleet::validate(&batch.printers.iter().map(Draft::key).collect::<Vec<_>>())
        .map_err(coded_enrollment_error)?;
    for draft in &mut batch.printers {
        draft.normalize().map_err(coded_enrollment_error)?;
    }
    let selections = batch
        .printers
        .iter()
        .map(|draft| {
            Ok(Selection {
                draft,
                companion: draft.companion()?,
            })
        })
        .collect::<ApiResult<Vec<_>>>()?;
    if selections
        .iter()
        .any(|s| !matches!(s.companion, Companion::None))
    {
        drop(local::authorize_admin(&state, &headers).await?);
    }
    let action = Action {
        id: batch.id,
        revision: batch.revision,
    };
    let request = super::Request::Enroll(Enrollment {
        state: &state,
        headers: &headers,
        selections,
    });
    check(&state, profile, action, Some(request))
        .await
        .map_err(coded_enrollment_error)
}

fn coded_enrollment_error(error: ApiError) -> ApiError {
    match error {
        ApiError::Conflict(_) => REVIEW_CHANGED,
        ApiError::Refused(reason) => ApiError::CodedRefusal {
            reason,
            code: "prusa_enrollment_invalid",
        },
        other => other,
    }
}

pub(super) struct Enrollment<'a> {
    state: &'a AppState,
    headers: &'a HeaderMap,
    selections: Vec<Selection<'a>>,
}

impl Enrollment<'_> {
    pub(super) fn selection(&self) -> Vec<Key> {
        self.selections.iter().map(|s| s.draft.key()).collect()
    }

    pub(super) async fn finish(
        self,
        account: &Accounts<'_>,
        saved: &Saved,
        check: Uuid,
        mut page: PrinterPage,
        tokens: &Tokens,
    ) -> ApiResult {
        let action = Action {
            id: saved.id,
            revision: saved.revision,
        };
        let Self {
            state,
            headers,
            selections,
        } = self;
        let verified = verify(selections, account, action, check, &page).await;
        let writing_local = verified
            .as_ref()
            .is_ok_and(|rows| rows.iter().any(|s| s.local.is_some()));
        let _configuration = if writing_local {
            Some(state.printer.sessions().configuration().lock().await)
        } else {
            None
        };
        let (grant, verified) = match verified {
            Ok(rows) if rows.iter().any(VerifiedSelection::needs_admin) => {
                match local::authorize_admin(state, headers).await {
                    Ok(grant) => (Some(grant), Ok(rows)),
                    Err(error) => (None, Err(error)),
                }
            }
            result => (None, result),
        };
        let mut tx = account
            .checked(saved, check, Some(tokens), Check::Verified)
            .await?;
        if writing_local && grant.is_some() {
            NewPrinter::lock_prusalink_setup(&mut tx).await?;
        }
        let mut change = Change::begin(account, saved, check, &mut page, tx, false).await?;
        let result = save_selection(&mut change, account, action, &page, verified).await;
        // Retire lost access and release the provider lease even if no enrollment saved.
        change.commit().await?;
        drop(grant);
        for session in result? {
            session.start(&state.printer);
        }
        Ok(StatusCode::NO_CONTENT.into_response())
    }
}

async fn verify<'a>(
    selections: Vec<Selection<'a>>,
    account: &Accounts<'_>,
    action: Action,
    check: Uuid,
    page: &PrinterPage,
) -> ApiResult<Vec<VerifiedSelection<'a>>> {
    let mut verified = Vec::with_capacity(selections.len());
    for selection in selections {
        verified.push(selection.verify(account, action, check, page).await?);
    }
    Ok(verified)
}

async fn save_selection(
    change: &mut Change<'_>,
    account: &Accounts<'_>,
    action: Action,
    page: &PrinterPage,
    verified: ApiResult<Vec<VerifiedSelection<'_>>>,
) -> ApiResult<Vec<NewPrusaLinkSession>> {
    let verified = verified?;
    let mut batch = change.enrollment().await?;
    let mut sessions = Vec::new();
    for row in verified {
        match row.save(&mut batch, account, action, page).await {
            Ok(session) => sessions.extend(session),
            Err(error) => {
                batch.rollback().await?;
                return Err(error);
            }
        }
    }
    batch.commit().await?;
    Ok(sessions)
}

impl VerifiedSelection<'_> {
    fn needs_admin(&self) -> bool {
        self.local.is_some() || self.buddy.is_some()
    }

    async fn save(
        self,
        batch: &mut Change<'_>,
        account: &Accounts<'_>,
        action: Action,
        page: &PrinterPage,
    ) -> ApiResult<Option<NewPrusaLinkSession>> {
        let printer = self.draft.review(account, action, page)?;
        let session = match self.local {
            Some(local) => Some(
                batch
                    .insert_local(&local.printer, local.hardware, local.camera)
                    .await?,
            ),
            None => None,
        };
        batch
            .insert(
                printer,
                &self.draft.name,
                self.draft.location.as_deref(),
                self.buddy,
            )
            .await?;
        Ok(session)
    }
}
