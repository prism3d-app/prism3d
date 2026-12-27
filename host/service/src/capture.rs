//! Private Settings routes. The release supplies the administration port of
//! its existing recorder; no registration means the capability is absent.

mod edit;
mod ingress;
mod offer;
mod view;

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, FromRequestParts, rejection::JsonRejection},
    http::{StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity, IdentityError},
    observations::capture_v1::{
        Administration, PolicyError, Revision, archives, display::Directory,
    },
};
use prism3d_identity::{error::ApiError, ingress::VerifiedUser};
use serde::Serialize;
use tower_http::set_header::SetResponseHeaderLayer;
use uuid::Uuid;

use crate::LocalIdentity;
use edit::Edit;
pub use ingress::Supervisor;
pub use offer::Offer;
use view::{Named, Preview, View, display};

// One full sparse configuration, including fleet assignments; never samples or files.
const EDIT_BYTES: usize = 1024 * 1024;

#[derive(Clone)]
enum Gate {
    Local(Arc<LocalIdentity>),
    Ingress(Arc<Supervisor>),
}

#[derive(Clone)]
struct Capture {
    gate: Gate,
    owner: Option<Owner>,
    offer: Offer,
}

#[derive(Clone)]
enum Owner {
    Schedules(Arc<dyn Administration>),
    Archives(Arc<dyn archives::Administration>),
}

impl Owner {
    async fn inspect(
        &self,
        caller: &Caller,
        edit: Option<&archives::Edit>,
    ) -> Result<archives::Overview, archives::Error> {
        match self {
            Self::Archives(port) => port.review(caller, edit).await,
            Self::Schedules(port) => {
                if edit.is_some_and(|e| e.archives.is_some()) {
                    return Err(archives::Error::PolicyUnavailable);
                }
                let capture = port.inspect(caller, edit.map(|e| &e.settings)).await?;
                Ok(archives::Overview {
                    capture,
                    archives: vec![],
                    policies: None,
                })
            }
        }
    }

    async fn save(
        &self,
        caller: &Caller,
        edit: archives::Edit,
    ) -> Result<Revision, archives::Error> {
        match self {
            Self::Archives(port) => port.replace(caller, edit).await,
            Self::Schedules(_) if edit.archives.is_some() => {
                Err(archives::Error::PolicyUnavailable)
            }
            Self::Schedules(port) => Ok(port.save(caller, edit.settings).await?),
        }
    }
}

/// Merge into the local settings router only in a capture-capable release.
/// Pass `None` for a configured but unavailable owner, never a new recorder.
pub fn local_routes(
    identity: Arc<LocalIdentity>,
    owner: Option<Arc<dyn Administration>>,
    offer: Offer,
) -> Router {
    routes(Gate::Local(identity), owner.map(Owner::Schedules), offer)
}

/// Mount behind verified Supervisor ingress, with the recorder's own audience.
pub fn ingress_routes(
    identity: Arc<Supervisor>,
    owner: Option<Arc<dyn Administration>>,
    offer: Offer,
) -> Router {
    routes(Gate::Ingress(identity), owner.map(Owner::Schedules), offer)
}

/// Use instead of `local_routes` for a release with archive selection.
pub fn local_archive_routes(
    identity: Arc<LocalIdentity>,
    owner: Arc<dyn archives::Administration>,
    offer: Offer,
) -> Router {
    routes(Gate::Local(identity), Some(Owner::Archives(owner)), offer)
}

/// Use instead of `ingress_routes` behind verified human ingress.
pub fn ingress_archive_routes(
    identity: Arc<Supervisor>,
    owner: Arc<dyn archives::Administration>,
    offer: Offer,
) -> Router {
    routes(Gate::Ingress(identity), Some(Owner::Archives(owner)), offer)
}

fn routes(gate: Gate, owner: Option<Owner>, offer: Offer) -> Router {
    Router::new()
        .route("/api/settings/capture", get(read).put(save))
        .route("/api/settings/capture/preview", post(preview))
        .layer(DefaultBodyLimit::max(EDIT_BYTES))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static("private, no-store"),
        ))
        .with_state(Capture { gate, owner, offer })
}

#[derive(Clone, Default)]
struct Directories(Arc<[Arc<dyn Directory>]>);

/// Bind installed owners to the capture routes only. A release without
/// names still supports editing by exact registration identities.
pub fn with_display(routes: Router, owners: Vec<Arc<dyn Directory>>) -> Router {
    routes.layer(axum::Extension(Directories(owners.into())))
}

struct Admin {
    caller: Caller,
    gate: Gate,
    owner: Owner,
    directories: Directories,
    offer: Offer,
}

impl Gate {
    async fn check(&self, caller: &Caller) -> Result<(), Failure> {
        let identity: &dyn Identity = match self {
            Self::Local(local) => local.as_ref(),
            Self::Ingress(ingress) => ingress.as_ref(),
        };
        identity
            .authorize(caller, Action::Administer)
            .await
            .map_err(|error| self.denied(error))?;
        Ok(())
    }

    fn denied(&self, error: IdentityError) -> Failure {
        let status = match error {
            IdentityError::NotAdmitted => StatusCode::UNAUTHORIZED,
            IdentityError::Forbidden => StatusCode::FORBIDDEN,
            IdentityError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
        };
        match self {
            Self::Local(_) => Failure::Denied(status),
            Self::Ingress(_) => Failure::Ingress(status),
        }
    }

    fn failure(&self, error: archives::Error) -> Failure {
        let archives::Error::Capture(error) = error else {
            return Failure::PolicyUnavailable;
        };
        match error {
            PolicyError::Access(error) => self.denied(error),
            PolicyError::Conflict => Failure::Changed,
            PolicyError::InvalidName
            | PolicyError::MissingProfile
            | PolicyError::UnknownTarget
            | PolicyError::InvalidRetention => Failure::Invalid,
            PolicyError::Unavailable => Failure::Unavailable,
        }
    }
}

// Check admission before consuming the body or revealing owner availability.
impl FromRequestParts<Capture> for Admin {
    type Rejection = Failure;

    async fn from_request_parts(parts: &mut Parts, state: &Capture) -> Result<Self, Failure> {
        let (caller, profile) = match &state.gate {
            Gate::Local(identity) => identity
                .verified_session(&parts.headers)
                .await
                .map_err(Failure::Host)?
                .ok_or(Failure::Denied(StatusCode::UNAUTHORIZED))?,
            Gate::Ingress(identity) => {
                let user = parts
                    .extensions
                    .remove::<VerifiedUser>()
                    .ok_or(Failure::Ingress(StatusCode::UNAUTHORIZED))?;
                let profile = user.profile();
                (identity.issue(user), profile.into())
            }
        };
        if !prism3d_identity::matches_profile(&parts.headers, profile.into()) {
            return Err(state.gate.denied(IdentityError::NotAdmitted));
        }
        state.gate.check(&caller).await?;
        Ok(Self {
            caller,
            gate: state.gate.clone(),
            owner: state.owner.clone().ok_or(Failure::Unavailable)?,
            directories: parts
                .extensions
                .get::<Directories>()
                .cloned()
                .unwrap_or_default(),
            offer: state.offer,
        })
    }
}

type Body = Result<Json<Edit>, JsonRejection>;

fn parse(body: Body) -> Result<archives::Edit, Failure> {
    let Json(edit) = body.map_err(|error| Failure::Body(error.status()))?;
    edit.try_into()
}

impl Admin {
    async fn inspect(&self, edit: Option<&archives::Edit>) -> Result<archives::Overview, Failure> {
        self.owner
            .inspect(&self.caller, edit)
            .await
            .map_err(|error| self.gate.failure(error))
    }

    async fn review(&self, edit: &mut archives::Edit) -> Result<archives::Overview, Failure> {
        if self.offer != Offer::Workshop && edit.archives.is_some() {
            self.offer
                .complete_archives(edit, self.inspect(None).await?)?;
        }
        let snapshot = self.inspect(Some(edit)).await?;
        if self.offer != Offer::Workshop {
            self.offer.verify(&snapshot, edit)?;
        }
        Ok(snapshot)
    }
}

async fn read(admin: Admin) -> Result<Json<Named<View>>, Failure> {
    let snapshot = admin.offer.project(admin.inspect(None).await?);
    let display = display(&admin, &snapshot.capture.channels).await?;
    let view = View::new(snapshot, admin.offer);
    admin.gate.check(&admin.caller).await?;
    Ok(Json(Named { view, display }))
}

async fn preview(admin: Admin, body: Body) -> Result<Json<Named<Preview>>, Failure> {
    let mut edit = parse(body)?;
    let snapshot = admin.offer.project(admin.review(&mut edit).await?);
    let display = display(&admin, &snapshot.capture.channels).await?;
    let view = Preview::new(snapshot, edit, admin.offer);
    admin.gate.check(&admin.caller).await?;
    Ok(Json(Named { view, display }))
}

#[derive(Serialize)]
struct Saved {
    revision: Uuid,
}

async fn save(admin: Admin, body: Body) -> Result<Json<Saved>, Failure> {
    let mut edit = parse(body)?;
    // Inspect before taking the Host write hold. The recorder still checks
    // this exact revision and the caller again at its atomic commit boundary.
    if admin.offer != Offer::Workshop {
        admin.review(&mut edit).await?;
    }
    // Hold the original Host credential and grant through the owner commit.
    // Supervisor has no local grant; the recorder rechecks its verified user.
    let caller = match &admin.gate {
        Gate::Local(identity) => identity
            .held_admin(&admin.caller)
            .await
            .map_err(Failure::Host)?
            .ok_or(Failure::Denied(StatusCode::FORBIDDEN))?,
        Gate::Ingress(_) => admin.caller,
    };
    let revision = admin
        .owner
        .save(&caller, edit)
        .await
        .map_err(|error| admin.gate.failure(error))?;
    Ok(Json(Saved {
        revision: revision.into(),
    }))
}

#[derive(Debug, thiserror::Error)]
enum Failure {
    #[error("capture access denied")]
    Denied(StatusCode),
    #[error("ingress access lost")]
    Ingress(StatusCode),
    #[error("host access unavailable")]
    Host(#[source] sqlx::Error),
    #[error("invalid capture request")]
    Body(StatusCode),
    #[error("invalid capture settings")]
    Invalid,
    #[error("capture settings changed")]
    Changed,
    #[error("capture owner unavailable")]
    Unavailable,
    #[error("archive policy unavailable")]
    PolicyUnavailable,
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let (status, code) = match self {
            Self::Denied(status) => return ApiError::Status(status).into_response(),
            Self::Ingress(status) => return ApiError::Ingress(status).into_response(),
            Self::Body(status) => (status, "invalid_capture_settings"),
            Self::Invalid => (StatusCode::UNPROCESSABLE_ENTITY, "invalid_capture_settings"),
            Self::Changed => (StatusCode::CONFLICT, "capture_changed"),
            Self::PolicyUnavailable => (StatusCode::CONFLICT, "archive_policy_unavailable"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "capture_unavailable"),
            Self::Host(cause) => {
                tracing::warn!(%cause, "capture settings access check failed");
                (StatusCode::SERVICE_UNAVAILABLE, "capture_unavailable")
            }
        };
        (status, Json(serde_json::json!({"code":code}))).into_response()
    }
}
