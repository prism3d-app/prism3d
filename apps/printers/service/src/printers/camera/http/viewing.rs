//! A Workshop viewer keeps the original selection even when playing its fallback.

use std::sync::Arc;

use axum::http::{HeaderMap, StatusCode};
use uuid::Uuid;

use super::{Kind, Playback, Purpose, Rate, Source, camera, confirm, still_selected};
use crate::app::AppState;
use crate::error::{ApiError, ApiResult};
use crate::permissions::Access;

pub(super) struct Viewing {
    state: AppState,
    headers: HeaderMap,
    access: Access,
    id: Uuid,
    source: Source,
}

impl Viewing {
    pub(super) async fn open(
        state: AppState,
        headers: HeaderMap,
        access: Access,
        id: Uuid,
    ) -> ApiResult<Arc<Self>> {
        let source = camera(&state, id, Purpose::Viewing).await?;
        Ok(Arc::new(Self {
            state,
            headers,
            access,
            id,
            source,
        }))
    }

    pub(super) fn socket(&self, rate: Rate) -> Option<Playback> {
        matches!(self.source.kind(), Kind::Rtsp | Kind::Webrtc | Kind::Usb)
            .then(|| rate.apply(self.state.cameras.watch(&self.source)))
    }

    pub(super) fn mjpeg(&self, rate: Rate) -> ApiResult<Playback> {
        let fallback = self.source.fallback();
        let media = fallback.as_ref().unwrap_or(&self.source);
        if !matches!(media.kind(), Kind::Mjpeg | Kind::Snapshot | Kind::Usb) {
            return Err(ApiError::Status(StatusCode::NOT_FOUND));
        }
        Ok(rate.apply(self.state.cameras.watch(media)))
    }

    pub(super) async fn check(&self) -> ApiResult<()> {
        still_selected(&self.state, self.id, &self.source, Purpose::Viewing).await?;
        confirm(&self.state, &self.headers, &self.access).await
    }

    /// Quiet feeds and blocked sockets also need to release the reader.
    pub(super) async fn revoked(self: Arc<Self>) {
        loop {
            tokio::time::sleep(super::super::WAIT).await;
            if self.check().await.is_err() {
                return;
            }
        }
    }
}
