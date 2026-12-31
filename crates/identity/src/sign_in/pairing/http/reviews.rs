//! Personal-browser decisions. An opaque handle selects the exact server-side
//! review; the client cannot supply a different purpose, key list or account.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Extension, Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use uuid::Uuid;
use webauthn_rs::prelude::PublicKeyCredential;

use super::{
    ApiError, ApiResult, Body, DENIED, DefaultBodyLimit, Host, MAX_BODY, Pairing, refusal,
    remaining_ms, request,
};
use crate::sign_in::pairing::Review;

const GONE: ApiError = ApiError::Status(StatusCode::GONE);
const MAX_REVIEWS: usize = 128;

#[derive(Clone, Default)]
struct Reviews(Arc<Mutex<HashMap<Uuid, Review>>>);

pub(in crate::sign_in) fn personal_routes() -> Router<Host> {
    Router::new()
        .route("/api/session/pairing/review", post(review))
        .route("/api/session/pairing/approve", post(approve))
        .route("/api/session/pairing/deny", post(deny))
        .layer(Extension(Reviews::default()))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

impl Reviews {
    async fn save(&self, review: Review) -> ApiResult<Uuid> {
        let mut pending = self.0.lock().await;
        Self::insert(&mut pending, review, Utc::now())
    }

    fn insert(
        pending: &mut HashMap<Uuid, Review>,
        review: Review,
        now: chrono::DateTime<Utc>,
    ) -> ApiResult<Uuid> {
        pending.retain(|_, value| value.expires_at() > now);
        if review.expires_at() <= now {
            return Err(GONE);
        }
        if pending.len() >= MAX_REVIEWS {
            return Err(ApiError::Status(StatusCode::TOO_MANY_REQUESTS));
        }
        let id = Uuid::new_v4();
        pending.insert(id, review);
        Ok(id)
    }

    async fn take(&self, site: &Pairing<'_>, id: Uuid) -> ApiResult<Review> {
        let session = crate::sign_in::checked_session(site.host, site.headers)
            .await
            .map_err(crate::error::internal("check pairing reviewer"))?
            .ok_or(DENIED)?;
        let mut pending = self.0.lock().await;
        if pending.get(&id).ok_or(GONE)?.approver != session.id {
            return Err(DENIED);
        }
        // A refused assertion spends this challenge too. A new review is
        // required for another attempt. Never hold this lock during SQL.
        pending.remove(&id).ok_or(GONE)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    code: String,
}

async fn review(
    State(host): State<Host>,
    Extension(reviews): Extension<Reviews>,
    headers: HeaderMap,
    body: Body<Lookup>,
) -> ApiResult<Json<Value>> {
    let (site, lookup) = request(&host, &headers, body)?;
    let review = site.review(&lookup.code).await.map_err(refusal)?;
    let mut packet = json!({
        "code": review.code(), "purpose": review.purpose(), "origin": review.origin(),
        "expires_at": review.expires_at(), "options": review.options(),
        "remaining_ms": remaining_ms(review.expires_at()),
    });
    packet["review"] = json!(reviews.save(review).await?);
    Ok(Json(packet))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Approval {
    review: Uuid,
    credential: PublicKeyCredential,
}

async fn approve(
    State(host): State<Host>,
    Extension(reviews): Extension<Reviews>,
    headers: HeaderMap,
    body: Body<Approval>,
) -> ApiResult<StatusCode> {
    let (site, decision) = request(&host, &headers, body)?;
    let review = reviews.take(&site, decision.review).await?;
    site.approve(review, decision.credential)
        .await
        .map_err(refusal)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Denial {
    review: Uuid,
}

async fn deny(
    State(host): State<Host>,
    Extension(reviews): Extension<Reviews>,
    headers: HeaderMap,
    body: Body<Denial>,
) -> ApiResult<StatusCode> {
    let (site, decision) = request(&host, &headers, body)?;
    let review = reviews.take(&site, decision.review).await?;
    site.deny(&review).await.map_err(refusal)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests;
