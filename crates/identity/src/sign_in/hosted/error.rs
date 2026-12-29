use std::fmt::Display;

use axum::http::StatusCode;

use crate::error::ApiError;
use crate::hosted_approval::ApprovalError;
use crate::hosted_approval::disconnect::DisconnectError;
use crate::hosted_approval::enrollment::EnrollmentError;
use crate::hosted_approval::linking::LinkError;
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

pub(super) fn link_error(error: LinkError) -> ApiError {
    match error {
        LinkError::Approval(error) => approval_error(error),
        LinkError::NotConfigured | LinkError::Database(_) => hosted_refusal("personal link")(error),
        LinkError::LocalProof => ApiError::CodedRefusal {
            code: "local_proof",
            reason: "Sign in again with your local passkey on a remembered browser.",
        },
        LinkError::Conflict => ApiError::CodedConflict {
            code: "link_conflict",
            reason: "This online sign-in could not be linked.",
        },
    }
}

pub(super) fn disconnect_error(error: DisconnectError) -> ApiError {
    match error {
        DisconnectError::Proof(error) => link_error(error),
        DisconnectError::Missing => ApiError::Status(StatusCode::NOT_FOUND),
        DisconnectError::Database(_) | DisconnectError::Browsers(_) => {
            hosted_refusal("personal disconnect")(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{future, time::Duration};

    use axum::{body::to_bytes, http::header, response::IntoResponse};
    use jsonwebtoken::errors::ErrorKind;
    use serde_json::Value;
    use webauthn_rs::prelude::WebauthnError;

    use super::*;
    use crate::browser_sessions::IssueError;
    use crate::hosted_approval::PollTransportError;

    async fn assert_status_only(error: ApiError, status: StatusCode) {
        assert!(matches!(error, ApiError::Status(actual) if actual == status));
        let response = error.into_response();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers().get(header::SET_COOKIE), None);
        assert!(
            to_bytes(response.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn approval_endings_denials_and_transport_failures_are_distinct() {
        let timeout = tokio::time::timeout(Duration::from_secs(1), future::pending::<()>())
            .await
            .unwrap_err();
        for (error, status) in [
            (ApprovalError::Ended, StatusCode::GONE),
            (ApprovalError::Expired, StatusCode::GONE),
            (ApprovalError::BrowserMismatch, StatusCode::FORBIDDEN),
            (ApprovalError::BrokerDenied, StatusCode::FORBIDDEN),
            (
                ApprovalError::Unverified(ErrorKind::InvalidToken.into()),
                StatusCode::FORBIDDEN,
            ),
            (
                ApprovalError::Transport(PollTransportError::InvalidLink),
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (
                ApprovalError::Timeout(timeout),
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (
                ApprovalError::Signing(ErrorKind::InvalidKeyFormat.into()),
                StatusCode::SERVICE_UNAVAILABLE,
            ),
        ] {
            assert_status_only(approval_error(error), status).await;
        }
    }

    #[tokio::test]
    async fn completion_refuses_ineligible_accounts_and_sanitizes_storage_failures() {
        assert_status_only(
            completion_error(CompletionError::Approval(ApprovalError::Ended)),
            StatusCode::GONE,
        )
        .await;
        assert_status_only(
            completion_error(CompletionError::Denied),
            StatusCode::FORBIDDEN,
        )
        .await;
        for error in [
            CompletionError::NotConfigured,
            CompletionError::Database(sqlx::Error::Protocol("private database detail".into())),
            CompletionError::Issue(IssueError::Storage(sqlx::Error::PoolClosed)),
        ] {
            assert_status_only(completion_error(error), StatusCode::SERVICE_UNAVAILABLE).await;
        }
    }

    #[tokio::test]
    async fn personal_link_operations_do_not_expose_storage_failures() {
        for error in [
            link_error(LinkError::NotConfigured),
            link_error(LinkError::Database(sqlx::Error::PoolClosed)),
            disconnect_error(DisconnectError::Database(sqlx::Error::PoolClosed)),
            disconnect_error(DisconnectError::Browsers(IssueError::Storage(
                sqlx::Error::PoolClosed,
            ))),
        ] {
            assert_status_only(error, StatusCode::SERVICE_UNAVAILABLE).await;
        }
        assert_status_only(
            link_error(LinkError::Approval(ApprovalError::Expired)),
            StatusCode::GONE,
        )
        .await;
    }

    #[tokio::test]
    async fn enrollment_exposes_only_the_codes_a_person_can_correct() {
        for (error, code) in [
            (EnrollmentError::InvalidName, "name"),
            (EnrollmentError::CodeGone, "code"),
        ] {
            let error = enrollment_error(error);
            assert!(matches!(error, ApiError::CodedRefusal { code: actual, .. } if actual == code));
            let response = error.into_response();
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
            let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["code"], code);
        }
        assert_status_only(
            enrollment_error(EnrollmentError::Approval(ApprovalError::Expired)),
            StatusCode::GONE,
        )
        .await;
        for error in [
            EnrollmentError::AlreadySignedIn,
            EnrollmentError::AlreadyLinked,
            EnrollmentError::ApprovalRequired,
            EnrollmentError::PasskeyRejected(WebauthnError::InvalidClientDataType),
        ] {
            assert_status_only(enrollment_error(error), StatusCode::FORBIDDEN).await;
        }
        for error in [
            EnrollmentError::NotConfigured,
            EnrollmentError::PasskeyUnavailable,
            EnrollmentError::PasskeyOptions(WebauthnError::InvalidClientDataType),
            EnrollmentError::Database(sqlx::Error::Protocol("private database detail".into())),
            EnrollmentError::Issue(IssueError::Storage(sqlx::Error::PoolClosed)),
        ] {
            assert_status_only(enrollment_error(error), StatusCode::SERVICE_UNAVAILABLE).await;
        }
    }
}
