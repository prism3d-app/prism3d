//! Optional Workspace composition. Do not gate Library startup or readiness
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
    host::identity_v1::{CallerIssuer, bind_caller_audience},
    storage::objects_v1::{LocationId, bind_owner},
};
use prism3d_storage::registry::LocalRegistry;
use project_service::{SliceLibrary, VerifiedProfile};
use serde_json::json;
use slicer_service::{Database, Engines, Jobs, StartError, Temporary, model::Server};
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
    selection: Selection,
    machines: Option<PathBuf>,
}

enum Selection {
    Omitted,
    Unavailable(&'static str),
    Sqlite(PathBuf),
    Postgres(String),
}

impl Selection {
    fn from_environment(root: &Path) -> Self {
        let mode = std::env::var_os("PRISM3D_SLICER");
        let url = std::env::var_os("PRISM3D_SLICER_DATABASE_URL");
        let peers = [
            std::env::var("DATABASE_URL").ok(),
            std::env::var("PRISM3D_STORAGE_DATABASE_URL").ok(),
        ];
        Self::select(root, mode.as_deref(), url.as_deref(), peers)
    }

    fn select(
        root: &Path,
        mode: Option<&std::ffi::OsStr>,
        url: Option<&std::ffi::OsStr>,
        peers: [Option<String>; 2],
    ) -> Self {
        match mode.and_then(std::ffi::OsStr::to_str) {
            Some("disabled") => return Self::Omitted,
            Some("home_assistant") => return Self::Unavailable("home_assistant_isolation"),
            Some("enabled") => (),
            None if mode.is_none() => return Self::Omitted,
            _ => return Self::Unavailable("configuration"),
        }
        let Some(url) = url else {
            return Self::Sqlite(root.join("slicer.sqlite3"));
        };
        let Some(url) = url.to_str() else {
            return Self::Unavailable("database_configuration");
        };
        let Ok(options) = postgres_options(url) else {
            return Self::Unavailable("database_configuration");
        };
        if peers.iter().flatten().any(|peer| {
            postgres_options(peer)
                .is_ok_and(|other| postgres_destination(&other) == postgres_destination(&options))
        }) {
            return Self::Unavailable("shared_database");
        }
        Self::Postgres(url.to_owned())
    }
}

#[derive(Clone)]
enum Service {
    Down(&'static str),
    Ready {
        router: Router,
        installed: Vec<Server>,
    },
}

#[derive(Clone)]
struct AdmissionRoute {
    issuer: Arc<CallerIssuer>,
    service: watch::Receiver<Service>,
}

impl Setup {
    pub fn new(root: &Path, registry: Arc<LocalRegistry>, initial: LocationId) -> Self {
        Self {
            root: root.to_owned(),
            registry,
            initial,
            selection: Selection::from_environment(root),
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
        if matches!(self.selection, Selection::Omitted) {
            return (router, None);
        }
        let (issuer, audience) = bind_caller_audience();
        let (status, service) = watch::channel(Service::Down("starting"));
        let guard = AdmissionRoute {
            issuer: Arc::new(issuer),
            service,
        };
        let routes = Router::new()
            .route(ROOT, any(dispatch))
            .route("/api/slicer/{*path}", any(dispatch))
            .layer(axum::middleware::from_fn(project_service::private_request))
            .with_state(guard);
        let access = Arc::new(Workspace {
            library,
            audience,
            machines: self.machines.take(),
        });
        let task = match &self.selection {
            Selection::Unavailable(reason) => {
                status.send_replace(Service::Down(reason));
                None
            }
            _ => Some(tokio::spawn(self.supervise(access, engines, status))),
        };
        (router.merge(routes), task)
    }

    async fn supervise(
        self,
        access: Arc<Workspace>,
        engines: impl Future<Output = Engines>,
        status: watch::Sender<Service>,
    ) {
        // Verify the package once in the optional worker, before starting its retry loop.
        let engines = engines.await;
        let mut delay = FIRST_RETRY;
        loop {
            let started = Instant::now();
            let reason = self.serve(access.clone(), engines.clone(), &status).await;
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
        access: Arc<Workspace>,
        engines: Engines,
        status: &watch::Sender<Service>,
    ) -> &'static str {
        let db = match &self.selection {
            Selection::Sqlite(path) => Database::Sqlite(path),
            Selection::Postgres(url) => Database::Postgres(url),
            Selection::Omitted | Selection::Unavailable(_) => return "configuration",
        };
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
        let (jobs, worker) = match Jobs::open(db, access, engines, Temporary { grant, area }).await
        {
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

async fn dispatch(
    State(route): State<AdmissionRoute>,
    axum::Extension(identity): axum::Extension<VerifiedProfile>,
    mut request: Request,
) -> Response {
    let state = route.service.borrow().clone();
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
            let caller = route.issuer.issue(identity);
            // The inner router matches the original URI. Don't forward the
            // outer catch-all path parameter or other routing extensions.
            request.extensions_mut().clear();
            request.extensions_mut().insert(Arc::new(caller));
            match router.oneshot(request).await {
                Ok(response) => response,
                Err(never) => match never {},
            }
        }
    }
}
