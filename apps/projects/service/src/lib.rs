//! Project service startup and routing.

mod community;
mod config;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod connectors;
mod database;
mod description;
mod discover;
mod library;
pub mod retention;
#[cfg(test)]
mod test_database;
pub mod three_mf;
mod vault;

use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::rejection::PathRejection;
use axum::extract::{FromRequestParts, Path, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use prism3d_contracts::host::identity_v1::Identity;
use prism3d_contracts::projects::protected_input_v1::{ProjectsAccess, ProjectsHistory};
use tokio::net::TcpListener;
use tower::ServiceExt;
use tower_http::services::ServeDir;
use tower_http::services::ServeFile;
use uuid::Uuid;

pub use config::Config;
pub use database::{Database, Engine, Pool};
pub use library::{
    Cleanup, LooseInput, ManagedStorage, ManagedStorageBindError, PROJECTS_OWNER, SliceLibrary,
    SliceSave, accounting,
};
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use library::{ProjectTierOutcome, ProjectTierStatus, ProjectTierStep, ProjectTiering};

const MAX_IMPORT_TEXT_BYTES: usize = 4096;

/// Why Projects could not start.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("database connection failed: {0}")]
    Connect(#[source] sqlx::Error),
    #[error("could not verify the Projects database: {0}")]
    VerifyDatabase(#[source] sqlx::Error),
    #[error("Projects requires a dedicated database (the public schema on PostgreSQL)")]
    SharedDatabase,
    #[error("Projects requires a local SQLite database with WAL enabled")]
    JournalMode,
    #[error(
        "Shared Library requires an empty Projects Library; keep the previous release and its database or configure a fresh Projects database"
    )]
    LegacyLibraryNotEmpty(#[source] sqlx::migrate::MigrateError),
    #[error("database migration failed: {0}")]
    Migrate(#[source] sqlx::migrate::MigrateError),
    #[error("could not register Projects storage locations: {0}")]
    Register(#[source] sqlx::Error),
    #[error("could not bind managed Projects storage: {0}")]
    ManagedStorage(#[from] ManagedStorageBindError),
    #[error("could not read a stable generation of connector secrets")]
    ConnectorMount(#[source] std::io::Error),
    #[error("could not create web search client: {0}")]
    WebSearch(#[source] reqwest::Error),
    #[error("bind failed: {0}")]
    Bind(#[source] std::io::Error),
}

/// Connects and migrates before binding a socket. Projects does not need the
/// workshop's tables or any other service in order to start.
pub async fn start(
    database_url: &str,
    bind: SocketAddr,
) -> Result<(TcpListener, Router), StartError> {
    start_configured(database_url, bind, Config::default()).await
}

pub async fn start_configured(
    database_url: &str,
    bind: SocketAddr,
    config: Config,
) -> Result<(TcpListener, Router), StartError> {
    let (listener, router, _) = start_with_staging(database_url, bind, config).await?;
    Ok((listener, router))
}

/// Keep production operations off the HTTP listener, even behind the proxy.
pub struct Staging {
    router: Router,
    library: library::Library,
    /// Run once in the background for as long as the service is up.
    pub cleanup: Cleanup,
}

impl Staging {
    /// Narrow Library port used only by the authenticated Workspace release.
    #[must_use]
    pub fn slices(&self) -> SliceLibrary {
        SliceLibrary::new(self.library.clone())
    }

    /// Private Projects operations. The release supplies an authenticated
    /// profile for each interactive call, never a Storage administration role.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[must_use]
    pub fn tiering(&self) -> Option<ProjectTiering> {
        ProjectTiering::new(self.library.clone())
    }

    /// Bind v1 preparation to the registered workflow and the Projects
    /// audience of Host Identity. The release supplies externally verified
    /// Projects history; it must not bind against an unreconciled restore.
    #[must_use]
    pub fn loose_input(
        &self,
        access: ProjectsAccess,
        identity: Arc<dyn Identity>,
        history: ProjectsHistory,
    ) -> LooseInput {
        LooseInput::new(self.library.clone(), access, identity, history)
    }
}

#[cfg(unix)]
impl Staging {
    /// The directory is the trust boundary. Only Projects may write it.
    pub async fn bind(
        self,
        directory: &std::path::Path,
    ) -> std::io::Result<(tokio::net::UnixListener, Router)> {
        use std::io::{Error, ErrorKind};
        use std::os::unix::fs::{FileTypeExt, PermissionsExt};
        use tokio::{
            fs,
            net::{UnixListener, UnixStream},
        };

        let metadata = fs::symlink_metadata(directory).await?;
        if !directory.is_absolute()
            || !metadata.is_dir()
            || metadata.permissions().mode() & 0o077 != 0
        {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "expected a private staging directory",
            ));
        }
        let path = directory.join("staging.sock");
        // A restart can leave a socket in a volume still mounted by Prism3D.
        // Never unlink an active listener or a non-socket file.
        if let Ok(entry) = fs::symlink_metadata(&path).await
            && entry.file_type().is_socket()
            && UnixStream::connect(&path)
                .await
                .is_err_and(|e| e.kind() == ErrorKind::ConnectionRefused)
        {
            fs::remove_file(&path).await?;
        }
        Ok((UnixListener::bind(path)?, self.router))
    }
}

pub async fn start_with_staging(
    database_url: &str,
    bind: SocketAddr,
    config: Config,
) -> Result<(TcpListener, Router, Staging), StartError> {
    start_database(&Database::Postgres(database_url.to_owned()), bind, config).await
}

/// Apply the selected Projects history and bind the service to its trusted network boundary.
pub async fn start_database(
    database: &Database,
    bind: SocketAddr,
    config: Config,
) -> Result<(TcpListener, Router, Staging), StartError> {
    let pool = Pool::connect(database).await?;
    ManagedStorage::bind(&pool, config.managed_storage.as_ref()).await?;
    tracing::info!(engine = ?pool.engine(), "Projects database ready");
    if config.managed_storage.is_none() {
        library::register_deployment(&pool, &config.storage)
            .await
            .map_err(StartError::Register)?;
    }

    let mut router = Router::new().route("/api/projects/health", get(project_health));
    if let Some(root) = &config.web_root {
        router = router.merge(web_routes(root));
    }
    let router = router
        .route_layer(axum::middleware::from_fn(private_request))
        .route("/health", get(|| async { "ok" }));
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let (config, registration) = connectors::initialize(config, &pool).await?;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let registration = None;
    let local = library::Library::new(pool.clone(), &config);
    let (library, private, cleanup) = library::routes(local.clone());
    let staging = Staging {
        router: private,
        library: local,
        cleanup,
    };
    let router = router
        .merge(library)
        .merge(community::routes(pool.clone(), registration))
        .merge(discover::routes(pool, config).map_err(StartError::WebSearch)?);
    let listener = TcpListener::bind(bind).await.map_err(StartError::Bind)?;
    Ok((listener, router, staging))
}

fn web_routes(root: &std::path::Path) -> Router {
    let index = ServeFile::new(root.join("index.html"));
    let detail = get(detail_page).with_state(index.clone());
    // Mark only documents for the proxy to replace with the installed release
    // shell. The assets and API keep their own namespaced addresses.
    Router::new()
        .route_service("/workspace", index.clone())
        .route_service("/workspace/library", index.clone())
        .route_service("/workspace/discover", index.clone())
        .route_service("/workspace/library/import", index.clone())
        .route("/workspace/library/projects/{id}", detail.clone())
        // Both editors ship with Workspace. Opening a device file needs only the document.
        .route_service("/workspace/cad", index.clone())
        .route_service("/workspace/slicer", index.clone())
        .route_service("/workspace/uploads", index)
        .route("/workspace/uploads/{id}", detail)
        .layer(tower_http::set_header::SetResponseHeaderLayer::overriding(
            axum::http::HeaderName::from_static("x-prism3d-document"),
            HeaderValue::from_static("projects"),
        ))
        .nest_service("/projects/assets", ServeDir::new(root.join("assets")))
}

async fn detail_page(
    State(index): State<ServeFile>,
    path: Result<Path<Uuid>, PathRejection>,
    request: Request,
) -> Response {
    if path.is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match index.oneshot(request).await {
        Ok(response) => response.into_response(),
        Err(never) => match never {},
    }
}

async fn project_health(_: Profile) -> &'static str {
    "ok"
}

/// Profile asserted by the private Workspace proxy, never a public credential.
#[derive(Clone, Copy)]
pub struct Profile(Uuid);

impl Profile {
    #[must_use]
    pub fn id(self) -> Uuid {
        self.0
    }
}

impl<S: Send + Sync> FromRequestParts<S> for Profile {
    type Rejection = Unauthorized;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        parts
            .extensions
            .get::<VerifiedProfile>()
            .map(|identity| identity.profile)
            .ok_or(Unauthorized)
    }
}

#[derive(Clone, Copy)]
enum Role {
    User,
    Admin,
}

/// The proxy's decision for one Workspace request. The role does not grant
/// access to another profile's private resources.
#[derive(Clone, Copy)]
pub struct VerifiedProfile {
    profile: Profile,
    role: Role,
}

impl VerifiedProfile {
    /// The owner of personal data for this request.
    #[must_use]
    pub fn id(self) -> Uuid {
        self.profile.id()
    }

    /// Whether this request may administer shared Workspace settings.
    #[must_use]
    pub fn is_admin(self) -> bool {
        matches!(self.role, Role::Admin)
    }
}

fn forwarded(headers: &HeaderMap) -> Option<VerifiedProfile> {
    let mut profiles = headers.get_all("x-prism3d-profile").iter();
    let id = Uuid::parse_str(profiles.next()?.to_str().ok()?).ok()?;
    let mut roles = headers.get_all("x-prism3d-role").iter();
    let role = match roles.next()?.as_bytes() {
        b"user" => Role::User,
        b"admin" => Role::Admin,
        _ => return None,
    };
    if profiles.next().is_some() || roles.next().is_some() || headers.contains_key(header::COOKIE) {
        return None;
    }
    Some(VerifiedProfile {
        profile: Profile(id),
        role,
    })
}

pub struct Unauthorized;

impl IntoResponse for Unauthorized {
    fn into_response(self) -> Response {
        json_error(StatusCode::UNAUTHORIZED, "Sign in to use Projects.")
    }
}

fn json_error(status: StatusCode, error: &'static str) -> Response {
    // Generic API refusals have stable codes independent of their display copy.
    // Endpoints with their own error types can still return more specific codes.
    let code = match status {
        StatusCode::BAD_REQUEST => "invalid_request",
        StatusCode::UNAUTHORIZED => "sign_in_required",
        StatusCode::FORBIDDEN => "forbidden",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::METHOD_NOT_ALLOWED => "method_not_allowed",
        StatusCode::REQUEST_TIMEOUT => "request_timeout",
        StatusCode::CONFLICT => "conflict",
        StatusCode::GONE => "gone",
        StatusCode::PRECONDITION_FAILED => "precondition_failed",
        StatusCode::PAYLOAD_TOO_LARGE => "payload_too_large",
        StatusCode::UNSUPPORTED_MEDIA_TYPE => "unsupported_media_type",
        StatusCode::UNPROCESSABLE_ENTITY => "invalid_input",
        StatusCode::SERVICE_UNAVAILABLE => "service_unavailable",
        _ => "request_failed",
    };
    (
        status,
        Json(serde_json::json!({ "error": error, "code": code })),
    )
        .into_response()
}

/// Admit Workspace routes only behind the private proxy that strips browser
/// credentials and replaces both identity headers with the Host's decision.
pub async fn private_request(mut request: Request, next: Next) -> Response {
    let mut response = if let Some(identity) = forwarded(request.headers()) {
        request.extensions_mut().insert(identity);
        next.run(request).await
    } else {
        Unauthorized.into_response()
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

#[cfg(test)]
mod error_tests {
    use axum::body::to_bytes;
    use axum::http::StatusCode;
    use serde_json::Value;

    use super::json_error;

    #[tokio::test]
    async fn generic_errors_have_wire_codes_independent_of_message() {
        for (status, code) in [
            (StatusCode::BAD_REQUEST, "invalid_request"),
            (StatusCode::UNAUTHORIZED, "sign_in_required"),
            (StatusCode::FORBIDDEN, "forbidden"),
            (StatusCode::NOT_FOUND, "not_found"),
            (StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed"),
            (StatusCode::REQUEST_TIMEOUT, "request_timeout"),
            (StatusCode::CONFLICT, "conflict"),
            (StatusCode::GONE, "gone"),
            (StatusCode::PRECONDITION_FAILED, "precondition_failed"),
            (StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large"),
            (StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_media_type"),
            (StatusCode::UNPROCESSABLE_ENTITY, "invalid_input"),
            (StatusCode::SERVICE_UNAVAILABLE, "service_unavailable"),
            (StatusCode::INTERNAL_SERVER_ERROR, "request_failed"),
        ] {
            let response = json_error(status, "Fixture message");
            assert_eq!(response.status(), status);
            let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["code"], code);
        }
    }
}
