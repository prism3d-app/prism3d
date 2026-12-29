use std::fmt::Display;

use axum::http::StatusCode;

use crate::error::ApiError;
use crate::hosted_approval::ApprovalError;
use crate::hosted_approval::enrollment::EnrollmentError;
use crate::hosted_approval::workshop::CompletionError;

pub(super) const UNAVAILABLE: ApiError = ApiError::Status(StatusCode::SERVICE_UNAVAILABLE);

pub(super) fn approval_error(error: ApprovalError) -> ApiError {
    match error {
        ApprovalError::Ended | ApprovalError::Expired => ApiError::Status(StatusCode::GONE),
        ApprovalError::Transport(_) | ApprovalError::Timeout(_) | ApprovalError::Signing(_) => {
            hosted_refusal("broker transport")(error)
        }
        _ => super::DENIED,
    }
}

pub(super) fn completion_error(error: CompletionError) -> ApiError {
    match error {
        CompletionError::Approval(error) => approval_error(error),
        CompletionError::Denied => super::DENIED,
        CompletionError::NotConfigured
        | CompletionError::Database(_)
        | CompletionError::Issue(_) => hosted_refusal("local completion")(error),
    }
}

pub(super) fn enrollment_error(error: EnrollmentError) -> ApiError {
    match error {
        EnrollmentError::Approval(error) => approval_error(error),
        EnrollmentError::InvalidName => ApiError::CodedRefusal {
            code: "name",
            reason: "Enter your name to join.",
        },
        EnrollmentError::CodeGone => ApiError::CodedRefusal {
            code: "code",
            reason: "That code is no longer available.",
        },
        EnrollmentError::AlreadySignedIn
        | EnrollmentError::AlreadyLinked
        | EnrollmentError::ApprovalRequired
        | EnrollmentError::PasskeyRejected(_) => super::DENIED,
        EnrollmentError::NotConfigured
        | EnrollmentError::PasskeyUnavailable
        | EnrollmentError::PasskeyOptions(_)
        | EnrollmentError::Database(_)
        | EnrollmentError::Issue(_) => hosted_refusal("local enrollment")(error),
    }
}

pub(super) fn hosted_refusal<E: Display>(stage: &'static str) -> impl FnOnce(E) -> ApiError {
    move |error| {
        tracing::warn!(%error, stage, "hosted sign-in unavailable");
        UNAVAILABLE
    }
}
