//! Only the Host or verified Supervisor ingress sets these headers (ADR 0015).
//! Client credentials and Spoolman addresses never enter this route group.
use std::ops::{Deref, DerefMut};
use std::sync::Arc;

use axum::extract::{FromRequestParts, Request};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use prism3d_contracts::host::identity_v1::{AdmissionTarget, Caller, Identity};
use prism3d_host::{HostPool, HostTransaction, LocalIdentity};
use prism3d_identity::ForwardedIdentity;
use prism3d_identity::cookie::Session;
use prism3d_identity::ingress::VerifiedUser;
use prism3d_identity::sign_in::permissions::{self, Action};
use prism3d_identity::sign_in::{Target, admit_access};

use crate::database::{Pool, Transaction};
use crate::{AppState, Failure, Mode};

pub fn admin(headers: &HeaderMap) -> bool {
    matches!(
        ForwardedIdentity::from_headers(headers),
        Some(ForwardedIdentity::Admin(_))
    )
}

pub async fn inventory(request: Request, next: Next) -> Result<Response, StatusCode> {
    ForwardedIdentity::from_headers(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(next.run(request).await)
}

/// Machine routes take only their own scoped token or allowlisted address.
pub async fn integration(mut request: Request, next: Next) -> Response {
    let headers = request.headers_mut();
    headers.remove(axum::http::header::COOKIE);
    headers.remove("x-prism3d-profile");
    headers.remove("x-prism3d-role");
    next.run(request).await
}

pub async fn administration(request: Request, next: Next) -> Result<Response, StatusCode> {
    match ForwardedIdentity::from_headers(request.headers()) {
        Some(ForwardedIdentity::Admin(_)) => Ok(next.run(request).await),
        Some(ForwardedIdentity::User(_)) => Err(StatusCode::FORBIDDEN),
        None => Err(StatusCode::UNAUTHORIZED),
    }
}

/// Admission is not a write grant. Extract the proof before reading the body,
/// but take no connection until the handler has finished any external work.
pub struct Admin {
    pub pool: Pool,
    proof: Proof,
}

pub(crate) enum Proof {
    Bundled(Arc<LocalIdentity>, Arc<Caller>),
    PrivateFixture,
    Local(LocalAuthority, Session),
    Ingress(VerifiedUser),
}

/// The local Host pool for session reads and the sign-in write fence.
#[derive(Clone)]
pub(crate) struct LocalAuthority(pub(crate) HostPool);

impl FromRequestParts<AppState> for Proof {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, StatusCode> {
        Ok(match state.mode {
            Mode::Bundled => match &state.identity {
                Some(identity) => Proof::Bundled(
                    identity.clone(),
                    parts
                        .extensions
                        .get::<Arc<Caller>>()
                        .cloned()
                        .ok_or(StatusCode::FORBIDDEN)?,
                ),
                None => Proof::PrivateFixture,
            },
            Mode::HomeAssistant => Proof::Ingress(
                parts
                    .extensions
                    .remove::<VerifiedUser>()
                    .ok_or(StatusCode::FORBIDDEN)?,
            ),
            Mode::Standalone => Proof::Local(
                parts
                    .extensions
                    .get::<LocalAuthority>()
                    .cloned()
                    .ok_or(StatusCode::FORBIDDEN)?,
                parts
                    .extensions
                    .remove::<Session>()
                    .ok_or(StatusCode::FORBIDDEN)?,
            ),
        })
    }
}

impl Proof {
    /// An event is a new inventory read, not foreground activity or a write.
    pub(crate) async fn admits_inventory(&self) -> bool {
        match self {
            Self::Bundled(identity, caller) => identity
                .admit(caller, AdmissionTarget::Inventory)
                .await
                .is_ok(),
            Self::Local(host, session) => {
                match permissions::read_session_access(&host.0, session).await {
                    Ok(access) => {
                        access.is_some_and(|grant| admit_access(Target::Inventory, &grant).is_ok())
                    }
                    Err(error) => {
                        tracing::error!(%error, "could not verify Filament stream access");
                        false
                    }
                }
            }
            Self::Ingress(user) => user.authorize(Action::ViewWorkshop).await.is_ok(),
            Self::PrivateFixture => true,
        }
    }
}

impl FromRequestParts<AppState> for Admin {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, StatusCode> {
        Ok(Self {
            pool: state.pool.clone(),
            proof: Proof::from_request_parts(parts, state).await?,
        })
    }
}

impl Admin {
    async fn confirm_ingress(&self) -> Result<(), Failure> {
        if let Proof::Ingress(user) = &self.proof {
            user.authorize(Action::Administer)
                .await
                .map_err(Failure::Ingress)?;
        }
        Ok(())
    }

    pub async fn begin(&self) -> Result<AdminTransaction, Failure> {
        self.fence().await?.begin().await
    }

    /// Acquire Host authority before checking a source and opening a Filament transaction.
    pub(crate) async fn fence(&self) -> Result<AdminFence<'_>, Failure> {
        let host_guard = match &self.proof {
            Proof::Bundled(identity, caller) => Some(
                identity
                    .hold_filament_administration(caller)
                    .await?
                    .ok_or(Failure::Forbidden)?,
            ),
            Proof::Local(host, session) => Some(
                prism3d_host::hold_local_filament_administration(&host.0, session)
                    .await?
                    .ok_or(Failure::Forbidden)?,
            ),
            Proof::PrivateFixture | Proof::Ingress(_) => None,
        };
        Ok(AdminFence {
            admin: self,
            host_guard,
        })
    }

    /// An insert or delete can also block after acquiring the connection.
    pub async fn commit(&self, tx: AdminTransaction) -> Result<(), Failure> {
        self.confirm_ingress().await?;
        tx.commit().await?;
        Ok(())
    }
}

pub(crate) struct AdminFence<'a> {
    admin: &'a Admin,
    host_guard: Option<HostTransaction<'static>>,
}

impl AdminFence<'_> {
    /// A local Host transaction already fences SQLite writes. Validate a source
    /// within it rather than reserving another writer on the same database.
    pub(crate) fn host_transaction(&mut self) -> Option<&mut HostTransaction<'static>> {
        self.host_guard.as_mut()
    }

    pub(crate) async fn begin(self) -> Result<AdminTransaction, Failure> {
        let tx = self.admin.pool.begin().await?;
        self.admin.confirm_ingress().await?;
        Ok(AdminTransaction {
            tx,
            _host_guard: self.host_guard,
        })
    }
}

pub struct AdminTransaction {
    tx: Transaction<'static>,
    _host_guard: Option<HostTransaction<'static>>,
}

impl Deref for AdminTransaction {
    type Target = Transaction<'static>;

    fn deref(&self) -> &Self::Target {
        &self.tx
    }
}

impl DerefMut for AdminTransaction {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.tx
    }
}

impl AdminTransaction {
    pub async fn commit(self) -> sqlx::Result<()> {
        self.tx.commit().await
    }

    pub async fn rollback(self) -> sqlx::Result<()> {
        self.tx.rollback().await
    }
}
