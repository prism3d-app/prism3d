//! Personal browser preferences and optional jobs. Do not gate Library startup or readiness
//! on a Slicer database, worker, tool or temporary disk.

mod access;
mod engines;
#[cfg(test)]
mod tests;

use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use prism3d_contracts::{
    host::identity_v1::{Caller, CallerIssuer, bind_caller_audience},
    storage::objects_v1::{LocationId, bind_owner},
};
use prism3d_storage::registry::LocalRegistry;
use project_service::{SliceLibrary, VerifiedProfile};
use serde_json::json;
use slicer_service::{Database, Engines, Slicer, StartError, Temporary, model::Server};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{Instant, sleep},
};
use tower::ServiceExt;
use uuid::Uuid;

use crate::release_storage::{postgres_destination, postgres_options};
use access::Workspace;

const OWNER: Uuid = Uuid::from_u128(0xa1f78a02_8b8e_4766_9c5b_fec3c862379b);
const ROOT: &str = "/api/slicer";
const FIRST_RETRY: Duration = Duration::from_secs(1);
const MAX_RETRY: Duration = Duration::from_secs(30);

pub(super) struct Setup {
    root: PathBuf,
    registry: Arc<LocalRegistry>,
    initial: LocationId,
    mode: JobMode,
    database: Result<Database, &'static str>,
    machines: Option<PathBuf>,
}

enum JobMode {
    Omitted,
    Unavailable(&'static str),
    Enabled,
}

impl JobMode {
    fn select(mode: Option<&std::ffi::OsStr>) -> Self {
        match mode.and_then(std::ffi::OsStr::to_str) {
            Some("disabled") => Self::Omitted,
            Some("home_assistant") => Self::Unavailable("home_assistant_isolation"),
            Some("enabled") => Self::Enabled,
            None if mode.is_none() => Self::Omitted,
            _ => Self::Unavailable("configuration"),
        }
    }
}

fn database(
    root: &Path,
    url: Option<&std::ffi::OsStr>,
    peers: [Option<String>; 2],
) -> Result<Database, &'static str> {
    let Some(url) = url else {
        return Ok(Database::Sqlite(root.join("slicer.sqlite3")));
    };
    let Some(url) = url.to_str() else {
        return Err("database_configuration");
    };
    let Ok(options) = postgres_options(url) else {
        return Err("database_configuration");
    };
    if peers.iter().flatten().any(|peer| {
        postgres_options(peer)
            .is_ok_and(|other| postgres_destination(&other) == postgres_destination(&options))
    }) {
        return Err("shared_database");
    }
    Ok(Database::Postgres(url.to_owned()))
}

#[derive(Clone)]
enum Service {
    Down(&'static str),
    Ready {
        router: Router,
        installed: Vec<Server>,
    },
}

impl Setup {
    pub fn new(root: &Path, registry: Arc<LocalRegistry>, initial: LocationId) -> Self {
        Self {
            root: root.to_owned(),
            registry,
            initial,
            mode: JobMode::select(std::env::var_os("PRISM3D_SLICER").as_deref()),
            database: database(
                root,
                std::env::var_os("PRISM3D_SLICER_DATABASE_URL").as_deref(),
                [
                    std::env::var("DATABASE_URL").ok(),
                    std::env::var("PRISM3D_STORAGE_DATABASE_URL").ok(),
                ],
            ),
            machines: std::env::var_os("PRISM3D_SLICE_TARGET_DIR").map(PathBuf::from),
        }
    }

    pub fn mount_release(
        self,
        router: Router,
        library: SliceLibrary,
    ) -> (Router, Option<JoinHandle<()>>) {
        self.mount(router, library, engines::installed())
    }

    fn mount(
        mut self,
        router: Router,
        library: SliceLibrary,
        engines: impl Future<Output = Engines> + Send + 'static,
    ) -> (Router, Option<JoinHandle<()>>) {
        let (issuer, audience) = bind_caller_audience();
        let access = Arc::new(Workspace {
            library,
            audience,
            machines: self.machines.take(),
        });
        let slicer = self
            .database
            .as_ref()
            .map(|db| Arc::new(Slicer::new(db.clone(), access)));
        let mut routes = slicer_service::browser_routes(slicer.as_ref().ok().cloned());
        let (status, service) = watch::channel(Service::Down("starting"));
        if !matches!(self.mode, JobMode::Omitted) {
            routes = routes.merge(
                Router::new()
                    .route(ROOT, any(dispatch))
                    .route("/api/slicer/{*path}", any(dispatch))
                    .with_state(service),
            );
        }
        let routes = routes
            .layer(axum::middleware::from_fn_with_state(
                Arc::new(issuer),
                caller,
            ))
            .layer(axum::middleware::from_fn(project_service::private_request));
        let task = match (&self.mode, slicer) {
            (JobMode::Omitted, _) => None,
            (JobMode::Unavailable(reason), _) | (JobMode::Enabled, Err(reason)) => {
                status.send_replace(Service::Down(reason));
                None
            }
            (JobMode::Enabled, Ok(owner)) => {
                Some(tokio::spawn(self.supervise(owner, engines, status)))
            }
        };
        (router.merge(routes), task)
    }

    async fn supervise(
        self,
        slicer: Arc<Slicer>,
        engines: impl Future<Output = Engines>,
        status: watch::Sender<Service>,
    ) {
        // Verify the package once in the optional worker, before starting its retry loop.
        let engines = engines.await;
        let mut delay = FIRST_RETRY;
        loop {
            let started = Instant::now();
            let reason = self.serve(&slicer, engines.clone(), &status).await;
            // A return from a healthy worker starts a new outage, even
            // when its reason matches the last failure before recovery.
            let repeated = matches!(
                status.send_replace(Service::Down(reason)),
                Service::Down(prior) if prior == reason
            );
            if started.elapsed() >= MAX_RETRY {
                delay = FIRST_RETRY;
            }
            if !repeated {
                tracing::warn!(reason, ?delay, "server slicing unavailable; retrying");
            }
            sleep(delay).await;
            delay = (delay * 2).min(MAX_RETRY);
        }
    }

    async fn serve(
        &self,
        slicer: &Slicer,
        engines: Engines,
        status: &watch::Sender<Service>,
    ) -> &'static str {
        let (grant, verifier) = bind_owner(OWNER.into());
        let path = self.root.join("slices");
        // A reused Compose volume can have group bits left by an earlier
        // mount. Pin only the expected child; never chmod a symlink target.
        let directory = path.clone();
        if !matches!(
            tokio::task::spawn_blocking(move || private_mode(&directory)).await,
            Ok(Ok(()))
        ) {
            return "temporary_storage";
        }
        let area = self
            .registry
            .temporary(verifier, self.initial, path, 4 * 1024 * 1024 * 1024);
        let mut installed: Vec<_> = engines.keys().copied().collect();
        installed.sort_by_key(|key| *key as u8);
        let (jobs, worker) = match slicer.jobs(engines, Temporary { grant, area }).await {
            Ok(started) => started,
            Err(StartError::Temporary) => return "temporary_storage",
            Err(StartError::Preallocation) => return "preallocation",
            Err(StartError::NotDedicated) => return "shared_database",
            Err(StartError::Configuration) => return "database_configuration",
            Err(StartError::Database(_) | StartError::Migration(_)) => return "database",
        };
        status.send_replace(Service::Ready {
            router: slicer_service::routes(jobs),
            installed,
        });
        match worker.run().await {
            Err(slicer_service::Error::Dependency) => "temporary_storage",
            Err(slicer_service::Error::Store(_)) => "database",
            _ => "worker",
        }
    }
}

fn private_mode(path: &Path) -> Result<(), ()> {
    use std::os::unix::fs::PermissionsExt;
    let directory = match prism3d_storage::directory(path) {
        Ok(root) => root,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(()),
    };
    let mode = directory.metadata().or(Err(()))?.permissions().mode();
    if mode & 0o777 != 0o700 {
        directory
            .set_permissions(std::fs::Permissions::from_mode(0o700))
            .or(Err(()))?;
    }
    Ok(())
}

async fn caller(
    State(issuer): State<Arc<CallerIssuer>>,
    axum::Extension(identity): axum::Extension<VerifiedProfile>,
    mut request: Request,
    next: axum::middleware::Next,
) -> Response {
    request
        .extensions_mut()
        .insert(Arc::new(issuer.issue(identity)));
    next.run(request).await
}

async fn dispatch(
    State(service): State<watch::Receiver<Service>>,
    axum::Extension(caller): axum::Extension<Arc<Caller>>,
    mut request: Request,
) -> Response {
    let state = service.borrow().clone();
    match state {
        Service::Down(reason) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"state":"unavailable","reason":reason})),
        )
            .into_response(),
        Service::Ready { installed, .. }
            if request.uri().path() == ROOT && request.method() == Method::GET =>
        {
            let state = if installed.is_empty() {
                "empty"
            } else {
                "installed"
            };
            Json(json!({"state":state,"installed":installed})).into_response()
        }
        Service::Ready { router, .. } => {
            // The inner router matches the original URI. Don't forward the
            // outer catch-all path parameter or other routing extensions.
            request.extensions_mut().clear();
            request.extensions_mut().insert(caller);
            match router.oneshot(request).await {
                Ok(response) => response,
                Err(never) => match never {},
            }
        }
    }
}
