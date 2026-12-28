use std::{collections::HashMap, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Path, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header},
    routing::{get, put},
};
use prism3d_contracts::host::{
    devices_v1::{Capability, DeviceError, Freshness, MeterHold},
    identity_v1::Caller,
};
use sea_query::LockType;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Alerts, Configuration, Policy, measured, store};
use crate::{
    app::AppState,
    database::Transaction,
    error::{ApiError, ApiResult, internal, unread_body},
    permissions::Action,
    power::{PowerDevices, http::failure},
};

const UNAVAILABLE: ApiError = ApiError::Unavailable("Power alert settings are unavailable.");
const CHANGED: ApiError = ApiError::CodedConflict {
    code: "power_alert_changed",
    reason: "Reload and review the current watt meter, recipients and alert settings.",
};

pub(crate) fn routes(devices: Option<Arc<PowerDevices>>) -> Router<AppState> {
    let Some(devices) = devices else {
        return Router::new();
    };
    Router::new()
        .route("/api/printers/power-alerts", get(read))
        .route("/api/printers/power-alerts/{id}", put(save))
        .layer(DefaultBodyLimit::max(8192))
        .layer(Extension(devices))
}

#[derive(Serialize)]
struct Meter {
    binding: Uuid,
    name: String,
    source_revision: Option<Uuid>,
    fresh: bool,
}

#[derive(Serialize)]
struct Printer {
    id: Uuid,
    name: String,
    meter: Option<Meter>,
    policy: Option<Policy>,
}

fn private<T>(value: T) -> ([(header::HeaderName, &'static str); 1], Json<T>) {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(value))
}

async fn read(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Json<Vec<Printer>>)> {
    let caller = app.current_session(&headers).await?;
    let alerts = app
        .power_alerts
        .as_ref()
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    let links = crate::power::store::links(&app.pool)
        .await
        .map_err(failure)?;
    let mut policies: HashMap<_, _> = store::policies(&app.pool, false)
        .await
        .map_err(internal("read power policies"))?
        .into_iter()
        .map(|p| (p.printer_id, p))
        .collect();
    let mut printers = Vec::new();
    for (id, name) in store::names(&app.pool)
        .await
        .map_err(internal("read printers for power alerts"))?
    {
        let role = links
            .get(&id)
            .into_iter()
            .flatten()
            .find(|role| role.key.capability == Capability::Power);
        let meter = match role {
            Some(role) => {
                let binding = Uuid::from(role.key.revision);
                let (source_revision, fresh) = status(alerts, id, binding).await?;
                Some(Meter {
                    binding,
                    name: role.name.clone().unwrap_or_else(|| "Power meter".into()),
                    source_revision,
                    fresh,
                })
            }
            None => None,
        };
        printers.push(Printer {
            id,
            name,
            meter,
            policy: policies.remove(&id),
        });
    }
    let _permission = caller
        .hold(Action::Administer)
        .await
        .map_err(internal("authorize power alerts read"))?
        .ok_or(ApiError::Status(StatusCode::FORBIDDEN))?;
    Ok(private(printers))
}

async fn status(alerts: &Alerts, id: Uuid, binding: Uuid) -> ApiResult<(Option<Uuid>, bool)> {
    let Some(meter) = store::assignment(&alerts.inputs.pool, id, binding)
        .await
        .map_err(internal("read power assignment"))?
    else {
        return Ok((None, false));
    };
    match alerts.inputs.source.hold(meter.endpoint).await {
        Ok(hold) => Ok((
            Some(hold.target.revision.into()),
            hold.sample.is_some_and(|sample| {
                sample.observed_at() >= meter.from
                    && measured(sample).is_some()
                    && sample.freshness(hold.now) == Freshness::Fresh
            }),
        )),
        Err(
            DeviceError::SourceChanged | DeviceError::BindingChanged | DeviceError::Unavailable,
        ) => Ok((None, false)),
        Err(error) => Err(failure(error)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    revision: Option<Uuid>,
    configuration: Option<Configuration>,
}

async fn save(
    State(app): State<AppState>,
    Extension(devices): Extension<Arc<PowerDevices>>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: Result<Json<Edit>, JsonRejection>,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Json<Policy>)> {
    let Json(Edit {
        revision,
        configuration,
    }) = body.map_err(unread_body)?;
    let caller = app.current_session(&headers).await?;
    let alerts = app.power_alerts.as_ref().ok_or(UNAVAILABLE)?;
    let (mut tx, authority) = if let Some(config) = &configuration {
        let (tx, hold) = enable(&app, &devices, alerts, &caller.caller, id, config).await?;
        (tx, Box::new(hold) as Box<dyn Send>)
    } else {
        // Disable without reaching the meter or Host's destination registry.
        let (mut tx, admin) = app.admin_write(&headers).await?;
        lock_printer(&mut tx, id).await?;
        (tx, Box::new(admin) as Box<dyn Send>)
    };
    let old = store::locked(&mut tx, id)
        .await
        .map_err(internal("read current power policy"))?;
    if old.as_ref().map(|p| p.revision) != revision || (old.is_none() && configuration.is_none()) {
        return Err(CHANGED);
    }
    // Do not use the earlier source snapshot's time as the edit boundary:
    // a reading may have arrived while we were waiting for the writer.
    let after = (devices.clock)().timestamp_nanos_opt().ok_or(UNAVAILABLE)?;
    let saved = store::save(&mut tx, id, old, configuration, after)
        .await
        .map_err(internal("save power alert"))?;
    tokio::spawn(async move {
        let result = tx.commit().await;
        drop(authority);
        result
    })
    .await
    .map_err(|error| {
        tracing::warn!(%error, "power alert policy commit interrupted");
        UNAVAILABLE
    })?
    .map_err(internal("commit power alert"))?;
    Ok(private(saved))
}

async fn enable(
    app: &AppState,
    devices: &PowerDevices,
    alerts: &Alerts,
    caller: &Caller,
    id: Uuid,
    config: &Configuration,
) -> ApiResult<(Transaction<'static>, MeterHold)> {
    if !config.valid() {
        return Err(ApiError::CodedRefusal {
            code: "invalid_power_alert",
            reason: "Enter a threshold, a plain-text message and at least one enabled destination.",
        });
    }
    check_destinations(alerts, config).await?;
    let meter = store::assignment(&app.pool, id, config.binding)
        .await
        .map_err(internal("check reviewed meter"))?
        .ok_or(CHANGED)?;
    let hold = devices
        .devices
        .hold_admin_meter(&devices.grant, caller, meter.endpoint)
        .await
        .map_err(failure)?;
    if config.source_revision != Uuid::from(hold.target.revision) {
        return Err(CHANGED);
    }
    let mut tx = app
        .pool
        .begin_read_committed()
        .await
        .map_err(internal("begin power alert edit"))?;
    lock_printer(&mut tx, id).await?;
    if crate::power::store::meter(&mut tx, id, config.binding)
        .await
        .map_err(failure)?
        != Some(meter)
    {
        return Err(CHANGED);
    }
    Ok((tx, hold))
}

async fn lock_printer(tx: &mut Transaction<'_>, id: Uuid) -> ApiResult<()> {
    crate::power::store::lock_printer(tx, id.into(), LockType::Update)
        .await
        .map(|_| ())
        .map_err(failure)
}

async fn check_destinations(alerts: &Alerts, config: &Configuration) -> ApiResult<()> {
    let sender = &alerts.sender;
    let enabled = sender
        .host
        .destinations(&sender.grant)
        .await
        .map_err(|error| {
            tracing::warn!(%error, "could not check power alert destinations");
            UNAVAILABLE
        })?;
    if !config
        .destinations
        .iter()
        .all(|selection| enabled.contains(&selection.destination()))
    {
        return Err(CHANGED);
    }
    Ok(())
}
