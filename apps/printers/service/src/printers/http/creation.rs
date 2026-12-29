//! PrusaLink setup from a private printer needs stronger evidence than
//! standalone setup. Both create the same ordinary workshop session.

#[cfg(test)]
mod tests;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use uuid::Uuid;

use super::{AppState, NewPrinter, Protocol, Target, inputs, models, store};
use crate::database::Transaction;
use crate::error::{ApiError, ApiResult, internal};
use crate::printers::{camera, protocol::ProbeError, prusalink};

fn start(state: &AppState, connection: store::Connection, verified: Option<[u8; 32]>) {
    state.sessions.material_changed();
    state
        .sessions
        .watch(state.http.clone(), state.pool.clone(), connection, verified);
}

pub(super) fn watch(
    state: &AppState,
    connection: store::Connection,
    verified: Option<[u8; 32]>,
) -> Response {
    let id = connection.id;
    start(state, connection, verified);
    (StatusCode::CREATED, Json(json!({ "id": id }))).into_response()
}

/// A validated manual camera selection for a new workshop printer.
pub struct SharedCamera(Box<inputs::CameraEdit>);

impl SharedCamera {
    /// Parses the same primary URLs accepted by the workshop's printer form.
    ///
    /// # Errors
    /// Returns a coded refusal if the URL has no host or uses an unsupported scheme.
    pub fn parse(value: &str) -> ApiResult<Self> {
        let url = camera::parse(value).ok_or(ApiError::CodedRefusal {
            code: "prusa_camera_url",
            reason: "Enter a valid RTSP, RTSPS, HTTP or HTTPS camera URL.",
        })?;
        Ok(Self(Box::new(inputs::CameraEdit {
            primary: Some(inputs::Primary::Custom(url)),
            kind: None,
            snapshot: None,
            moonraker: false,
        })))
    }
}

/// An inserted PrusaLink connection whose owner has not yet committed.
#[must_use]
pub struct NewPrusaLinkSession {
    connection: store::Connection,
    hardware: [u8; 32],
}

impl NewPrusaLinkSession {
    /// Starts the verified session after commit, under the configuration lock.
    pub fn start(self, runtime: &crate::Runtime) {
        start(&runtime.0, self.connection, Some(self.hardware));
    }
}

enum SavedPrusaLink {
    Existing(Uuid),
    Created(store::Connection),
}

impl<'a> NewPrinter<'a> {
    pub fn prusalink(
        address: &'a str,
        token: &'a str,
        model: &str,
        name: &'a str,
        location: Option<&'a str>,
    ) -> ApiResult<Self> {
        let model = models::find(model.trim())
            .filter(|model| model.protocol == Protocol::PrusaLink)
            .ok_or(ApiError::CodedRefusal {
                code: "prusalink_model",
                reason: "Choose a PrusaLink printer model.",
            })?;
        let secret = inputs::entered(Some(token))
            .filter(|s| !s.chars().any(char::is_control))
            .ok_or(ApiError::CodedRefusal {
                code: "prusalink_token",
                reason: "Enter the PrusaLink API key.",
            })?;
        let name = inputs::entered(Some(name))
            .filter(|s| s.chars().count() <= 256 && !s.chars().any(char::is_control))
            .ok_or(ApiError::CodedRefusal {
                code: "prusalink_name",
                reason: "Choose a workshop name of 1 to 256 characters.",
            })?;
        let location = inputs::entered(location);
        if location.is_some_and(|s| s.chars().count() > 80 || s.chars().any(char::is_control)) {
            return Err(ApiError::CodedRefusal {
                code: "prusalink_location",
                reason: "Choose a workshop location of at most 80 characters.",
            });
        }
        Ok(Self {
            name,
            location,
            camera_rotation: None,
            target: Target {
                address,
                secret: Some(secret),
                // Persist Digest mode so polls and controls use the same
                // transport policy as the original verification.
                username: Some(prusalink::DIGEST_USER),
                serial: None,
            },
            model,
        })
    }

    pub async fn verify_prusalink(&self) -> ApiResult<[u8; 32]> {
        let hardware = prusalink::verify_hardware(self.target)
            .await
            .map_err(|failure| match failure {
                ProbeError::BadToken | ProbeError::NeedsToken => ApiError::Upstream {
                    code: "prusalink_auth",
                    reason: "PrusaLink rejected the API key. Check the key and try again.",
                },
                _ => ApiError::Upstream {
                    code: "prusalink_unavailable",
                    reason: "Could not read PrusaLink status. Check the address and try again.",
                },
            })?;
        hardware.ok_or(ApiError::CodedConflict {
            code: "prusa_local_identity_missing",
            reason: "PrusaLink did not provide a verified serial number. Check its API key and firmware.",
        })
    }

    /// Called under the session configuration lock after all network checks.
    pub async fn save_shared(
        &self,
        runtime: &crate::Runtime,
        tx: Transaction<'_>,
        hardware: [u8; 32],
    ) -> ApiResult {
        self.save_prusalink(&runtime.0, tx, Some(hardware), None)
            .await
    }

    /// Serializes local setup before an enrollment locks any matched printer rows.
    ///
    /// # Errors
    /// Returns a database error if the setup lock cannot be acquired.
    pub async fn lock_prusalink_setup(tx: &mut Transaction<'_>) -> ApiResult<()> {
        store::lock_prusalink_setup(tx)
            .await
            .map_err(internal("lock PrusaLink setup"))
    }

    /// Adds a new workshop connection to the caller's enrollment transaction.
    /// The caller must hold the configuration lock and start the session only after commit.
    ///
    /// # Errors
    /// Fails if there is a conflicting workshop connection or the printer or camera cannot be saved.
    pub async fn insert_shared(
        &self,
        tx: &mut Transaction<'_>,
        hardware: [u8; 32],
        camera: Option<SharedCamera>,
    ) -> ApiResult<NewPrusaLinkSession> {
        match self
            .save_prusalink_in(tx, Some(hardware), camera.map(|camera| *camera.0))
            .await?
        {
            SavedPrusaLink::Existing(_) => Err(existing_match()),
            SavedPrusaLink::Created(connection) => Ok(NewPrusaLinkSession {
                hardware,
                connection,
            }),
        }
    }

    pub(crate) async fn save_prusalink(
        &self,
        state: &AppState,
        mut tx: Transaction<'_>,
        hardware: Option<[u8; 32]>,
        camera: Option<inputs::CameraEdit>,
    ) -> ApiResult {
        match self.save_prusalink_in(&mut tx, hardware, camera).await? {
            SavedPrusaLink::Existing(id) => Ok(Json(json!({ "id": id })).into_response()),
            SavedPrusaLink::Created(connection) => {
                tx.commit()
                    .await
                    .map_err(internal("commit PrusaLink printer"))?;
                Ok(watch(state, connection, hardware))
            }
        }
    }

    async fn save_prusalink_in(
        &self,
        tx: &mut Transaction<'_>,
        hardware: Option<[u8; 32]>,
        camera: Option<inputs::CameraEdit>,
    ) -> ApiResult<SavedPrusaLink> {
        if let Some(id) = store::prusalink_match(tx, self.target.address, hardware, None).await? {
            return Ok(SavedPrusaLink::Existing(id));
        }
        let connection = self
            .insert((&mut *tx).into(), None, hardware)
            .await
            .map_err(internal("insert PrusaLink printer"))?;
        crate::printers::maintenance::recommendations::seed(tx, connection.id, self.model.id)
            .await
            .map_err(internal("seed printer maintenance recommendations"))?;
        if let Some(change) = camera {
            store::save_camera(tx, connection.id, change).await?;
        }
        Ok(SavedPrusaLink::Created(connection))
    }
}

fn existing_match() -> ApiError {
    ApiError::CodedConflict {
        code: "prusa_local_already_shared",
        reason: "This printer already has a workshop connection. Review the match without adding another.",
    }
}
