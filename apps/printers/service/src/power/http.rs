//! Keep one Settings link and one card per printer. The browser echoes opaque
//! preconditions, never a provider address, an entity name or a wire command
//! as authority to operate an outlet.

mod settings;

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
};
use prism3d_contracts::{
    host::{
        configuration_v1::SourceVersion,
        devices_v1::{
            BoundReading, Capability, DeviceError, Evidence, Freshness, SwitchOutcome, SwitchState,
            Target,
        },
        identity_v1::{Caller, IdentityError},
    },
    observations::measurements_v1::{Reading, SourceGeneration},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{PowerDevices, bounded, store};
use crate::{
    app::AppState,
    error::{ApiError, ApiResult, internal, unread_body},
};

const CHANGED: ApiError = ApiError::CodedConflict {
    code: "printer_power_binding_changed",
    reason: "The outlet or binding changed. Refresh and review the current assignment.",
};

pub(crate) fn routes(devices: Arc<PowerDevices>) -> Router<AppState> {
    Router::new()
        .route(
            "/api/settings/home-assistant/power",
            get(settings::bindings),
        )
        .route(
            "/api/settings/home-assistant/power/{printer_id}",
            put(settings::save).delete(settings::detach),
        )
        .route("/api/home-assistant/power/readings", get(readings))
        .route(
            "/api/home-assistant/power/{printer_id}/switch",
            post(switch),
        )
        .layer(Extension(devices))
}

/// Opaque Settings precondition, not a credential. Always compare against
/// current discovery and fence the verified target through the local commit.
#[must_use]
pub fn discovery_version(version: SourceVersion, generation: SourceGeneration) -> String {
    format!(
        "{}.{}.{}",
        Uuid::from(version.source),
        Uuid::from(generation),
        Uuid::from(version.revision)
    )
}

pub(super) fn failure(error: DeviceError) -> ApiError {
    match error {
        DeviceError::Identity(IdentityError::NotAdmitted) => {
            ApiError::Status(StatusCode::UNAUTHORIZED)
        }
        DeviceError::Forbidden | DeviceError::Identity(IdentityError::Forbidden) => {
            ApiError::Status(StatusCode::FORBIDDEN)
        }
        DeviceError::Unavailable
        | DeviceError::Identity(IdentityError::Unavailable)
        | DeviceError::Submission(_) => {
            ApiError::Unavailable("Cannot verify the current power setup.")
        }
        DeviceError::Ambiguous => ApiError::Conflict(
            "Detach conflicting or legacy power links before assigning a dedicated outlet.",
        ),
        DeviceError::SourceChanged => ApiError::CodedConflict {
            code: "home_assistant_source_changed",
            reason: "The device connection changed. Choose the device again.",
        },
        DeviceError::BindingChanged
        | DeviceError::InvalidReading
        | DeviceError::NotFresh
        | DeviceError::Unsupported => CHANGED,
    }
}

pub(super) async fn session(app: &AppState, headers: &HeaderMap) -> ApiResult<Caller> {
    app.identity
        .session(headers)
        .await
        .map_err(internal("verify power session"))?
        .map(|(caller, _)| caller)
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Slots<T> {
    #[serde(skip_serializing_if = "Option::is_none")]
    plug_state: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    power: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    energy: Option<T>,
}

impl<T> Slots<T> {
    fn slot(&mut self, kind: Capability) -> ApiResult<&mut Option<T>> {
        match kind {
            Capability::Switch => Ok(&mut self.plug_state),
            Capability::Power => Ok(&mut self.power),
            Capability::Energy => Ok(&mut self.energy),
            Capability::Temperature | Capability::RelativeHumidity => Err(CHANGED),
        }
    }
}

#[derive(Serialize)]
struct Snapshot {
    readings: Vec<Card>,
}

#[derive(Default, Serialize)]
struct Card {
    printer_id: Uuid,
    revision: Option<String>,
    #[serde(flatten)]
    slots: Slots<Value>,
}

#[derive(Default, Serialize)]
struct Value {
    state: String,
    unit: Option<&'static str>,
}

impl Value {
    fn from_live(live: BoundReading, revision: &mut Option<String>) -> Self {
        match live.sample.evidence() {
            Evidence::Switch(Some(state)) => {
                // Assignment revision pins the entire endpoint. Rotation
                // changes the credential revision without changing that key.
                *revision = Some(confirmation(live));
                let state = match state {
                    SwitchState::On => "on",
                    SwitchState::Off => "off",
                };
                Self {
                    state: state.into(),
                    unit: None,
                }
            }
            Evidence::Measurement {
                reading: Reading::Available { value, .. },
                ..
            } => {
                let unit = if live.binding.capability == Capability::Power {
                    "W"
                } else {
                    "kWh"
                };
                Self {
                    state: value.get().to_string(),
                    unit: Some(unit),
                }
            }
            Evidence::Measurement {
                reading: Reading::Unavailable,
                ..
            }
            | Evidence::Switch(None) => Self::unavailable(),
        }
    }

    fn unavailable() -> Self {
        Self {
            state: "unavailable".into(),
            unit: None,
        }
    }
}

fn confirmation(live: BoundReading) -> String {
    format!(
        "{}.{}",
        Uuid::from(live.binding.revision),
        Uuid::from(live.sample.target().revision)
    )
}

async fn readings(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    headers: HeaderMap,
) -> ApiResult<Json<Snapshot>> {
    let caller = app
        .identity
        .viewer(&headers)
        .await
        .map_err(internal("verify power viewer"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let links = bounded(store::links(&devices.pool))
        .await
        .map_err(failure)?;
    let mut readings = Vec::with_capacity(links.len());
    let mut targets = Vec::new();
    for (&printer_id, roles) in &links {
        let mut card = Card {
            printer_id,
            ..Card::default()
        };
        for role in roles {
            let value = match devices.current(&caller, role.key).await {
                Ok(Some(live)) if live.freshness == Freshness::Fresh => {
                    targets.push(live.sample.target());
                    Value::from_live(live, &mut card.revision)
                }
                Err(
                    error @ (DeviceError::Forbidden
                    | DeviceError::Identity(_)
                    | DeviceError::Unavailable),
                ) => {
                    return Err(failure(error));
                }
                _ => Value::unavailable(),
            };
            *card.slots.slot(role.key.capability)? = Some(value);
        }
        readings.push(card);
    }
    // An edit or credential rotation can land between two reads. Recheck
    // every displayed target under the same fence before checking the links.
    let _permission = devices
        .devices
        .hold_snapshot(&devices.grant, &caller, &targets)
        .await
        .map_err(failure)?;
    if bounded(store::links(&devices.pool))
        .await
        .map_err(failure)?
        != links
    {
        return Err(CHANGED);
    }
    Ok(Json(Snapshot { readings }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    state: Desired,
    revision: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Desired {
    On,
    Off,
}

async fn switch(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    Path(printer): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Command>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let Json(command) = body.map_err(unread_body)?;
    let caller = session(&app, &headers).await?;
    let key = devices
        .key(&caller, printer.into(), Capability::Switch)
        .await
        .map_err(failure)?
        .ok_or(CHANGED)?;
    let live = devices
        .current(&caller, key)
        .await
        .map_err(failure)?
        .ok_or(CHANGED)?;
    if confirmation(live) != command.revision {
        return Err(CHANGED);
    }
    let state = match command.state {
        Desired::On => SwitchState::On,
        Desired::Off => SwitchState::Off,
    };
    // Only this explicit request can create a command. The port repeats
    // authorization, exclusivity, ownership, target and freshness checks.
    match devices
        .set_switch(&caller, key, live.sample.target(), state)
        .await
        .map_err(failure)?
    {
        SwitchOutcome::Acknowledged => Ok(StatusCode::NO_CONTENT),
        SwitchOutcome::Uncertain => Err(ApiError::Unavailable(
            "The outlet did not confirm the command. Check its state before trying again.",
        )),
    }
}
