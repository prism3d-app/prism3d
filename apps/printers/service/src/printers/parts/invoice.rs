//! Review and confirm vendor PDFs without retaining their bytes, then receive purchases.
pub(super) mod review;
pub(super) mod selection;

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::multipart::MultipartRejection;
use axum::extract::rejection::{BytesRejection, JsonRejection};
use axum::extract::{DefaultBodyLimit, Extension, Multipart, Path, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use filament::invoice::{Invoice, MAX_FILE, Refusal, read_purchase_pdf};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::app::AppState;
use crate::error::{ApiError, ApiResult, internal, unread_body};
use crate::permissions::Access;

use super::store::orders::{self, Confirmed, OpenOrder};
use super::{Created, PrivateJson, private};

const REVIEW: &str = "/api/printers/supplies/invoices/review";
const CONFIRM: &str = "/api/printers/supplies/invoices/confirm";
const ORDERS: &str = "/api/printers/supplies/invoices/orders";
const RECEIVE: &str = "/api/printers/supplies/invoices/orders/{id}/receive";
const RECEIPT_BODY_LIMIT: usize = 16 * 1024;

type FileDigest = sha2::digest::Output<Sha256>;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(transparent)]
#[sqlx(transparent)]
pub(super) struct OrderId(pub(super) Uuid);

pub(super) struct OrderIdentity(pub(super) String);

#[derive(Serialize, sqlx::FromRow)]
pub(super) struct Repeat {
    pub(super) id: OrderId,
    pub(super) added_on: DateTime<Utc>,
}

pub(super) struct Confirmation {
    pub(super) purchase: review::Purchase,
    pub(super) identity: OrderIdentity,
    pub(super) request_digest: Vec<u8>,
    pub(super) selection: selection::Selection,
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(REVIEW, post(preview).layer(DefaultBodyLimit::max(MAX_FILE)))
        .route(
            CONFIRM,
            post(confirm).layer(DefaultBodyLimit::max(selection::BODY_LIMIT)),
        )
        .route(ORDERS, get(open_orders))
        .route(
            RECEIVE,
            post(receive).layer(DefaultBodyLimit::max(RECEIPT_BODY_LIMIT)),
        )
}

pub(super) fn user_route(method: &Method, route: &str) -> bool {
    matches!(
        (method, route),
        (&Method::POST, REVIEW | CONFIRM | RECEIVE) | (&Method::GET | &Method::HEAD, ORDERS)
    )
}

async fn preview(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult<PrivateJson<review::Purchase>> {
    // A form on another origin cannot upload with this media type without a preflight.
    if !headers.get(header::CONTENT_TYPE).is_some_and(|value| {
        value
            .as_bytes()
            .eq_ignore_ascii_case(b"application/octet-stream")
    }) {
        return Err(ApiError::Status(StatusCode::UNSUPPORTED_MEDIA_TYPE));
    }
    let bytes = body.map_err(|rejected| ApiError::Status(rejected.status()))?;
    let (invoice, digest) = read(bytes, state.parts_invoice_readers.clone()).await?;
    let items = super::store::list(&state.pool)
        .await
        .map_err(internal("review printer part matches"))?;
    let mut review = review::Purchase::new(invoice, &items)?;
    review.repeat = orders::latest((&state.pool).into(), &review.identity(digest))
        .await?
        .map(|prior| prior.repeat);
    super::super::access::confirm(&state, &headers, &actor).await?;
    Ok(private(review))
}

async fn confirm(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Multipart, MultipartRejection>,
) -> ApiResult<Response> {
    // Browsers can send ordinary multipart forms cross-origin without a preflight.
    if headers
        .get("x-prism3d-parts-invoice")
        .is_none_or(|value| value != "confirm")
    {
        return Err(ApiError::Status(StatusCode::FORBIDDEN));
    }
    let (file, selection) =
        selection::upload(body.map_err(|error| ApiError::Status(error.status()))?).await?;
    let (invoice, digest) = read(file, state.parts_invoice_readers.clone()).await?;
    let purchase = review::Purchase::new(invoice, &[])?;
    let input = Confirmation {
        identity: purchase.identity(digest),
        request_digest: selection.fingerprint(digest)?,
        purchase,
        selection,
    };
    // Do not hold the Host grant or a database transaction during upload or parsing.
    let (mut tx, author, _grant) = super::write(&state, &headers).await?;
    let id = input.selection.id.0;
    let response = match orders::confirm(&mut tx, author, input).await? {
        Confirmed::Added => {
            super::commit(tx).await?;
            (StatusCode::CREATED, private(Created { id })).into_response()
        }
        Confirmed::Replayed => (StatusCode::OK, private(Created { id })).into_response(),
        Confirmed::Repeat(repeat) => (
            StatusCode::CONFLICT,
            private(RepeatWarning {
                code: "repeat_invoice",
                repeat,
            }),
        )
            .into_response(),
    };
    Ok(response)
}

#[derive(Serialize)]
struct RepeatWarning {
    code: &'static str,
    repeat: Repeat,
}

#[derive(Serialize)]
struct Orders {
    orders: Vec<OpenOrder>,
}

async fn open_orders(
    State(state): State<AppState>,
    Extension(actor): Extension<Access>,
    headers: HeaderMap,
) -> ApiResult<PrivateJson<Orders>> {
    let orders = orders::open(&state.pool).await?;
    super::super::access::confirm(&state, &headers, &actor).await?;
    Ok(private(Orders { orders }))
}

async fn receive(
    State(state): State<AppState>,
    Path(id): Path<OrderId>,
    headers: HeaderMap,
    body: Result<Json<selection::Receipt>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let receipt = body.map_err(unread_body)?.0.checked()?;
    let (mut tx, author, _grant) = super::write(&state, &headers).await?;
    orders::receive(&mut tx, id, author, receipt).await?;
    super::commit(tx).await
}

async fn read(bytes: Bytes, readers: Arc<Semaphore>) -> ApiResult<(Invoice, FileDigest)> {
    // Keep bounded blocking work even when a browser abandons its request.
    let Ok(permit) = readers.try_acquire_owned() else {
        return Err(ApiError::Status(StatusCode::SERVICE_UNAVAILABLE));
    };
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        read_purchase_pdf(&bytes)
            .map(|invoice| invoice.map(|value| (value, Sha256::digest(&bytes))))
    })
    .await
    .map_err(internal("read printer parts purchase"))?
    .map_err(refused)?
    .ok_or(ApiError::CodedRefusal {
        code: "unsupported_invoice",
        reason: "This PDF does not match a supported Bambu Lab or Prusa invoice.",
    })
}

fn refused(reason: Refusal) -> ApiError {
    match reason {
        Refusal::TooLarge => ApiError::Status(StatusCode::PAYLOAD_TOO_LARGE),
        Refusal::NotSupported => ApiError::CodedRefusal {
            code: "invoice_pdf_required",
            reason: "Choose an invoice PDF.",
        },
        Refusal::Unreadable => ApiError::CodedRefusal {
            code: "unreadable_invoice",
            reason: "This PDF could not be opened. Try an unlocked invoice PDF.",
        },
    }
}
