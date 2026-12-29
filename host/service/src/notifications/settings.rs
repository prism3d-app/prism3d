//! Admin-only settings. A new address gets a new identity, never the prior
//! address's secret, caller selections or in-flight notification.

use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, State, rejection::JsonRejection};
use axum::http::{HeaderMap, StatusCode, header};
use axum::{Extension, Json, Router, routing::get};
use prism3d_ai::key_check::still_current_host;
use prism3d_identity::error::{ApiError, ApiResult, internal};
use prism3d_identity::ingress::VerifiedUser;
use prism3d_identity::sign_in::permissions::{self, Action};
use serde::{Deserialize, Serialize};
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::Uuid;

use super::{Notification, Ntfy, Pool, SettingsKey, Transaction, source_revision, store};
use crate::Host;

const CHANGED: ApiError = ApiError::CodedConflict {
    code: "notification_destination_changed",
    reason: "The destination or Home Assistant connection changed. Reload settings.",
};
const INVALID: ApiError = ApiError::CodedRefusal {
    code: "invalid_notification_destination",
    reason: "Check the destination name and provider settings.",
};
const KEY: ApiError = ApiError::CodedConflict {
    code: "notification_key_unavailable",
    reason: "Restore the deployment settings key to save an ntfy destination.",
};

#[derive(Clone)]
struct Settings {
    pool: Pool,
    local: Option<Arc<Host>>,
    key: Option<Arc<SettingsKey>>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Edit {
    Add {
        name: String,
        enabled: bool,
        target: Target,
    },
    Enable {
        id: Uuid,
        revision: Uuid,
        enabled: bool,
    },
    Remove {
        id: Uuid,
        revision: Uuid,
    },
}

#[derive(Deserialize)]
#[serde(tag = "provider", rename_all = "snake_case", deny_unknown_fields)]
enum Target {
    Ntfy(Ntfy),
    HomeAssistant {
        source_revision: Uuid,
        service: Option<String>,
    },
}

#[derive(Serialize)]
struct Overview {
    source_revision: Option<Uuid>,
    destinations: Vec<Summary>,
}

#[derive(Serialize)]
struct Summary {
    id: Uuid,
    revision: Uuid,
    name: String,
    enabled: bool,
    provider: &'static str,
    needs_relink: bool,
}

pub(crate) fn local_routes(host: Host, key: Option<Arc<SettingsKey>>) -> Router {
    routes(Settings {
        pool: host.pool.clone(),
        local: Some(Arc::new(host)),
        key,
    })
}

pub(crate) fn ingress_routes(pool: Pool, key: Option<Arc<SettingsKey>>) -> Router {
    routes(Settings {
        pool,
        local: None,
        key,
    })
}

fn routes(settings: Settings) -> Router {
    // One target including its token, never a photo or list of messages.
    const MAX_EDIT: usize = 8192;
    Router::new()
        .route("/api/settings/notifications", get(show).put(apply))
        .layer(DefaultBodyLimit::max(MAX_EDIT))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("private, no-store"),
        ))
        .with_state(settings)
}

struct Admin {
    tx: Transaction<'static>,
    ingress: Option<VerifiedUser>,
}

impl Admin {
    async fn begin(
        settings: &Settings,
        headers: &HeaderMap,
        user: Option<Extension<VerifiedUser>>,
    ) -> ApiResult<Self> {
        if let Some(host) = &settings.local {
            let profile = prism3d_identity::sign_in::current_profile(host, headers)
                .await
                .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
            if !prism3d_identity::matches_profile(headers, profile) {
                return Err(ApiError::Status(StatusCode::UNAUTHORIZED));
            }
            let tx = permissions::begin(host, headers, Action::Administer).await?;
            return Ok(Self { tx, ingress: None });
        }
        let Extension(user) = user.ok_or(ApiError::Ingress(StatusCode::UNAUTHORIZED))?;
        if !prism3d_identity::matches_profile(headers, user.profile())
            || !user.access().allows(Action::Administer)
        {
            return Err(ApiError::Status(StatusCode::FORBIDDEN));
        }
        let tx = settings
            .pool
            .begin_fence()
            .await
            .map_err(internal("open notifications"))?;
        Ok(Self {
            tx,
            ingress: Some(user),
        })
    }

    async fn finish(self) -> ApiResult<()> {
        if let Some(user) = self.ingress {
            user.authorize(Action::Administer)
                .await
                .map_err(ApiError::Ingress)?;
        }
        self.tx
            .commit()
            .await
            .map_err(internal("commit notifications"))
    }
}

async fn show(
    State(settings): State<Settings>,
    headers: HeaderMap,
    user: Option<Extension<VerifiedUser>>,
) -> ApiResult<Json<Overview>> {
    let mut admin = Admin::begin(&settings, &headers, user).await?;
    let source_revision = source_revision(&mut admin.tx)
        .await
        .map_err(internal("read notification source"))?;
    let rows = store::list(&mut admin.tx)
        .await
        .map_err(internal("list notifications"))?;
    admin.finish().await?;
    let destinations = rows
        .into_iter()
        .map(|row| Summary {
            id: row.id,
            revision: row.revision,
            name: row.name,
            enabled: row.enabled,
            provider: if row.source_revision.is_some() {
                "home_assistant"
            } else {
                "ntfy"
            },
            needs_relink: row.source_revision.is_some() && row.source_revision != source_revision,
        })
        .collect();
    Ok(Json(Overview {
        source_revision,
        destinations,
    }))
}

async fn apply(
    State(settings): State<Settings>,
    headers: HeaderMap,
    user: Option<Extension<VerifiedUser>>,
    body: Result<Json<Edit>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let mut admin = Admin::begin(&settings, &headers, user).await?;
    // A decoder diagnostic can contain values from the body.
    let Json(edit) = body.map_err(|error| ApiError::Status(error.status()))?;
    let _configuration = settings
        .local
        .as_ref()
        .map(|host| {
            host.grant_fences
                .notification_configuration()
                .try_write_owned()
        })
        .transpose()
        .map_err(|_| CHANGED)?;
    let tx = &mut admin.tx;
    let changed = match edit {
        Edit::Add {
            name,
            enabled,
            target,
        } => {
            let name = name.trim();
            if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
                return Err(INVALID);
            }
            let id = Uuid::new_v4();
            let saved = target.prepare(tx, id, settings.key.as_deref()).await?;
            store::add(tx, id, name, enabled, saved)
                .await
                .map(|()| true)
        }
        Edit::Enable {
            id,
            revision,
            enabled,
        } => store::change(tx, id, revision, Some(enabled)).await,
        Edit::Remove { id, revision } => store::change(tx, id, revision, None).await,
    }
    .map_err(internal("save notification destination"))?;
    if !changed {
        return Err(CHANGED);
    }
    admin.finish().await?;
    Ok(StatusCode::NO_CONTENT)
}

impl Target {
    async fn prepare(
        self,
        tx: &mut Transaction<'_>,
        id: Uuid,
        key: Option<&SettingsKey>,
    ) -> ApiResult<store::Target> {
        match self {
            Self::Ntfy(ntfy) => {
                let key = key.ok_or(KEY)?;
                if !still_current_host(tx, key)
                    .await
                    .map_err(internal("verify settings key"))?
                {
                    return Err(KEY);
                }
                Ok(store::Target {
                    sealed_ntfy: Some(ntfy.seal(id, key).ok_or(INVALID)?),
                    source_revision: None,
                    notify_service: None,
                })
            }
            Self::HomeAssistant {
                source_revision: revision,
                service,
            } => {
                Notification::parse(service.as_deref()).ok_or(INVALID)?;
                if source_revision(tx)
                    .await
                    .map_err(internal("verify notification source"))?
                    != Some(revision)
                {
                    return Err(CHANGED);
                }
                Ok(store::Target {
                    sealed_ntfy: None,
                    source_revision: Some(revision),
                    notify_service: service,
                })
            }
        }
    }
}
