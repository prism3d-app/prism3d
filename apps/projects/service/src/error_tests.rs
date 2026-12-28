use axum::body::to_bytes;
use axum::http::StatusCode;
use serde_json::Value;

use super::json_error;

#[tokio::test]
async fn generic_errors_have_wire_codes_independent_of_message() {
    for (status, code) in [
        (StatusCode::BAD_REQUEST, "invalid_request"),
        (StatusCode::UNAUTHORIZED, "sign_in_required"),
        (StatusCode::FORBIDDEN, "forbidden"),
        (StatusCode::NOT_FOUND, "not_found"),
        (StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"),
        (StatusCode::REQUEST_TIMEOUT, "request_timeout"),
        (StatusCode::CONFLICT, "conflict"),
        (StatusCode::GONE, "gone"),
        (StatusCode::PRECONDITION_FAILED, "precondition_failed"),
        (StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
        (StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_media_type"),
        (StatusCode::UNPROCESSABLE_ENTITY, "invalid_input"),
        (StatusCode::SERVICE_UNAVAILABLE, "service_unavailable"),
        (StatusCode::INTERNAL_SERVER_ERROR, "request_failed"),
    ] {
        let response = json_error(status, "Fixture message");
        assert_eq!(response.status(), status);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], code);
    }
}
