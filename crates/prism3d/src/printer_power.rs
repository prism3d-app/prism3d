//! Installed power is live-only. No writer is registered until the release
//! can prove Observations custody and bounded SQLite permission waits.

use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{MatchedPath, Request, State},
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    routing::get,
};
use printer_service::{
    Runtime,
    database::Pool,
    power::{PowerDevices, discovery_version},
};
use prism3d_contracts::host::{
    devices_v1::{Authority, DeviceError},
    identity_v1::{Action, IdentityError},
};
use prism3d_home_assistant::{HomeAssistantMonitor, PowerPause};
use prism3d_host::{
    LocalHomeAssistant, LocalIdentity,
    power::{DryerStatus, PowerMonitor, PowerRefresh, ShutdownError},
};
use prism3d_http::{ApiError, ApiResult, internal};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc, oneshot};

#[derive(Clone)]
struct Picker {
    identity: Arc<LocalIdentity>,
    source: Arc<LocalHomeAssistant>,
}

pub(super) struct Installed {
    pool: Pool,
    picker: Picker,
    refresh: PowerRefresh,
    changed: Arc<Notify>,
    pauses: mpsc::Receiver<PowerPause>,
}

pub(super) fn install(
    printer: Runtime,
    pool: &Pool,
    identity: Arc<LocalIdentity>,
    home_assistant: HomeAssistantMonitor,
) -> (Runtime, Installed, HomeAssistantMonitor) {
    let (mut refresh, source) = PowerRefresh::home_assistant(identity.installed_home_assistant());
    let (home_assistant, pauses) = home_assistant.coordinate_power();
    let devices = PowerDevices::new(pool.clone(), |bindings| refresh.machines(bindings));
    let (printer, alerts) = printer.with_power_alerts(refresh.meter_source());
    if let Some(alerts) = alerts {
        refresh.observe_meters(move |samples| {
            let alerts = alerts.clone();
            async move { alerts.observe(samples).await }
        });
    }
    let installed = Installed {
        pool: pool.clone(),
        picker: Picker { identity, source },
        refresh,
        changed: Arc::default(),
        pauses,
    };
    (
        printer.with_power_devices(devices),
        installed,
        home_assistant,
    )
}

impl Installed {
    pub(super) fn settings(&self) -> Router {
        Router::new()
            .route("/api/settings/home-assistant/power/devices", get(discover))
            .with_state(self.picker.clone())
    }

    pub(super) fn notify_changes(&self, router: Router) -> Router {
        router.route_layer(middleware::from_fn_with_state(self.changed.clone(), wake))
    }

    pub(super) async fn supervise(
        self,
        serving: impl Future<Output = Result<(), String>>,
    ) -> Result<(), String> {
        supervise_server(serving, |stopped| self.run(stopped)).await
    }

    async fn run(mut self, mut stopped: oneshot::Receiver<()>) -> Result<(), String> {
        let mut owner = Owner::Idle(self.refresh);
        // Reconcile at startup and after missed hints. Only PowerRefresh
        // polls Core; this timer reads Machines presence, not equipment.
        let mut reconcile = tokio::time::interval(Duration::from_secs(30));
        reconcile.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let changed = tokio::select! {
                _ = &mut stopped => break,
                Some(pause) = self.pauses.recv() => {
                    owner = Owner::Idle(owner.drain().await?);
                    pause.until_commit().await;
                    false
                }
                () = self.changed.notified() => true,
                _ = reconcile.tick() => false,
            };
            let assigned = match PowerDevices::assigned(&self.pool).await {
                Ok(assigned) => assigned,
                Err(error) => {
                    tracing::warn!(%error, "cannot check power assignments");
                    continue;
                }
            };
            owner = match (owner, assigned) {
                (Owner::Idle(refresh), true) => Owner::Running(refresh.start()),
                (Owner::Running(monitor), false) => Owner::Idle(stop(monitor).await?),
                (Owner::Running(monitor), true) if changed => {
                    monitor.changed();
                    Owner::Running(monitor)
                }
                (other, _) => other,
            };
        }
        owner.drain().await?;
        Ok(())
    }
}

// A failed drain must stop the release, not leave Settings permanently
// waiting on a dead coordinator. In the other direction, even a server
// failure must signal shutdown and wait for any admitted work to finish.
async fn supervise_server<E, F>(
    serving: impl Future<Output = Result<(), E>>,
    run: impl FnOnce(oneshot::Receiver<()>) -> F,
) -> Result<(), E>
where
    F: Future<Output = Result<(), E>>,
{
    let (stop, stopped) = oneshot::channel();
    let worker = run(stopped);
    tokio::pin!(worker);
    tokio::select! {
        result = &mut worker => result,
        result = serving => {
            drop(stop);
            worker.await?;
            result
        }
    }
}

enum Owner {
    Idle(PowerRefresh),
    Running(PowerMonitor),
}

impl Owner {
    async fn drain(self) -> Result<PowerRefresh, String> {
        match self {
            Owner::Idle(refresh) => Ok(refresh),
            Owner::Running(monitor) => stop(monitor).await,
        }
    }
}

async fn stop(monitor: PowerMonitor) -> Result<PowerRefresh, String> {
    checked_drain(monitor.shutdown().await).map_err(|error| error.to_string())
}

#[derive(Debug, thiserror::Error)]
enum DrainError {
    #[error("power monitor stopped without confirming a drain")]
    Monitor,
    #[error("power history requires reconciliation")]
    Reconciliation,
}

fn checked_drain(result: Result<PowerRefresh, ShutdownError>) -> Result<PowerRefresh, DrainError> {
    // This live-only release cannot reconcile an interrupted writer. Even
    // a drained owner with an empty backlog is not proof of a clean receipt.
    match result {
        Err(ShutdownError::Monitor(_)) => Err(DrainError::Monitor),
        Err(ShutdownError::Publication { .. }) => Err(DrainError::Reconciliation),
        Ok(refresh)
            if refresh.unresolved().next().is_some()
                || refresh.unresolved_dryers().next().is_some()
                || !matches!(refresh.dryer_status(), None | Some(DryerStatus::Idle)) =>
        {
            Err(DrainError::Reconciliation)
        }
        Ok(refresh) => Ok(refresh),
    }
}

async fn wake(
    State(changed): State<Arc<Notify>>,
    request: Request,
    next: Next,
) -> axum::response::Response {
    let path = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    let relevant = matches!(
        (request.method(), path),
        (
            &Method::PUT | &Method::DELETE,
            Some("/api/settings/home-assistant/power/{printer_id}")
        ) | (
            &Method::POST,
            Some(
                "/api/settings/home-assistant/test"
                    | "/api/home-assistant/power/{printer_id}/switch"
            )
        )
    );
    let response = next.run(request).await;
    if relevant && response.status().is_success() {
        changed.notify_one();
    }
    response
}

async fn discover(State(picker): State<Picker>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let (caller, _) = picker
        .identity
        .verified_session(&headers)
        .await
        .map_err(internal("verify power discovery session"))?
        .ok_or(ApiError::Status(StatusCode::UNAUTHORIZED))?;
    let admin = || Authority::hold(&*picker.identity, &caller, Action::Administer);
    drop(admin().await.map_err(refusal)?);
    let result = picker.source.provider().power_choices().await;
    let _grant = admin().await.map_err(refusal)?;
    let choices = result.map_err(refusal)?.ok_or(ApiError::Conflict(
        "Connect Home Assistant before choosing a device.",
    ))?;
    Ok(Json(json!({
        "source": choices.source,
        "source_id": discovery_version(choices.version, choices.generation),
        "devices": choices.devices,
    })))
}

fn refusal(error: DeviceError) -> ApiError {
    match error {
        DeviceError::Forbidden
        | DeviceError::Identity(IdentityError::Forbidden | IdentityError::NotAdmitted) => {
            ApiError::Status(StatusCode::FORBIDDEN)
        }
        DeviceError::SourceChanged | DeviceError::Ambiguous => {
            ApiError::Conflict("The device registry changed. Discover the device again.")
        }
        _ => ApiError::Unavailable("Could not verify power devices."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Eq)]
    enum Failure {
        WorkerInterrupted,
        ServerStopped,
    }

    #[tokio::test]
    async fn an_interrupted_publication_never_returns_the_owner_for_normal_reuse() {
        let identity = LocalIdentity::new(prism3d_identity::Host {
            product: prism3d_identity::Product::Prism3D,
            pool: prism3d_host::HostPool::Sqlite(
                sqlx::SqlitePool::connect_lazy("sqlite::memory:").unwrap(),
            ),
            grant_fences: Default::default(),
            session_key: Arc::new([0; 32]),
            public_url: "http://localhost".into(),
            providers: Arc::default(),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            login_index: None,
            web_index: None,
        });
        let (owner, _) = PowerRefresh::home_assistant(identity.installed_home_assistant());
        let owner = checked_drain(Ok(owner)).unwrap();
        let interrupted = || async {
            let task = tokio::spawn(std::future::pending::<()>());
            task.abort();
            task.await.unwrap_err()
        };
        let failure = ShutdownError::Publication {
            cause: interrupted().await,
            owner: Box::new(owner),
        };
        assert!(matches!(
            checked_drain(Err(failure)),
            Err(DrainError::Reconciliation)
        ));
        assert!(matches!(
            checked_drain(Err(ShutdownError::Monitor(interrupted().await))),
            Err(DrainError::Monitor)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn failed_drain_stops_an_otherwise_healthy_server() {
        let failed = supervise_server(std::future::pending(), |_stop| async {
            Err(Failure::WorkerInterrupted)
        });
        let result = tokio::time::timeout(Duration::from_secs(1), failed).await;
        assert_eq!(result.unwrap(), Err(Failure::WorkerInterrupted));
    }

    #[tokio::test]
    async fn server_failure_still_waits_for_the_worker() {
        let mut drained = false;
        let result = supervise_server(async { Err(Failure::ServerStopped) }, |stop| async {
            assert!(stop.await.is_err());
            drained = true;
            Ok(())
        })
        .await;
        assert!(drained);
        assert_eq!(result, Err(Failure::ServerStopped));
    }
}
