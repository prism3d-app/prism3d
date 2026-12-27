//! Release-owned location bootstrap. Local metadata stays outside every managed
//! root. An existing enrollment is never initialized again, even during outages.

use std::collections::BTreeMap;
use std::fs::{DirBuilder, File};
use std::io::{self, ErrorKind};
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use prism3d_contracts::host::notifications_v1::{Caller, bind};
use prism3d_identity::ingress::Ingress;
use prism3d_storage::registry::{
    Installation, LocalRegistry, RegistryError, WarningWorker, deployment,
};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use tokio::task::JoinSet;

use crate::{HostPool, SettingsKey, notifications::Delivery};

const DIRECTORY: &str = "PRISM3D_STORAGE_DIR";
const ARCHIVE: &str = "PRISM3D_STORAGE_ARCHIVE_DIR";
const S3: &str = "PRISM3D_STORAGE_S3_DIR";
const CATALOG: &str = "catalog.sqlite3";
// Deployment-owned, beside the catalog and outside all managed roots.
const PAUSE_WARNINGS: &str = "warnings.suspended";
// Match the managed clip catalog's bounded wait for another writer.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// One Storage registration. Clones share the catalog, reader leases and lock.
#[derive(Clone)]
pub struct Mount {
    /// The release binds each installed owner to this same registry.
    pub registry: Arc<LocalRegistry>,
    /// Stable Storage identity, including the initial local destination.
    pub installation: Installation,
    pub(super) settings_available: bool,
    warnings_suspended: bool,
    warnings: Arc<OnceLock<JoinSet<()>>>,
    _lock: Arc<File>,
}

/// Failure to establish exclusive local custody or open a configured destination.
#[derive(Debug, thiserror::Error)]
pub enum MountError {
    #[error("{DIRECTORY} must name an absolute private local directory")]
    Directory,
    #[error("the archive must be an absolute dedicated directory outside Storage")]
    Archive,
    #[error("cannot prepare and lock the private Storage directory")]
    Custody(#[from] io::Error),
    #[error("could not open the Storage catalog")]
    Catalog(#[from] sqlx::Error),
    #[error("could not migrate the Storage catalog")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("could not verify the Storage destination: {0}")]
    Registry(#[from] RegistryError),
    #[error("invalid deployment limit on managed clips")]
    Quota,
    #[error("cannot load the trusted Storage S3 deployment")]
    Deployment(#[from] deployment::Error),
}

#[derive(Clone, Copy)]
enum Primary {
    Local,
    Clips { quota: Option<u64> },
}

impl Primary {
    fn key(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Clips { .. } => "clips",
        }
    }
}

impl Mount {
    /// Start one background consumer per release mount, not per router clone.
    /// The last mount cancels the worker, including any pending provider wait.
    /// Return false if this mount has suspended warning delivery.
    pub fn start_warnings(
        &self,
        pool: HostPool,
        key: Option<Arc<SettingsKey>>,
        supervisor: Option<Ingress>,
    ) -> bool {
        if !self.settings_available || self.warnings_suspended {
            return false;
        }
        self.warnings.get_or_init(|| {
            let (grant, access) = bind(Caller::Storage);
            let host = Arc::new(
                Delivery::new(pool, access, key, supervisor)
                    .for_warnings(self.registry.warning_claims()),
            );
            let worker = WarningWorker::new(self.registry.clone(), host, grant);
            let mut tasks = JoinSet::new();
            tasks.spawn(worker.run());
            tasks
        });
        true
    }

    /// Open Storage for Settings when no installed owner depends on its custody.
    /// Keep the authenticated routes unavailable on failure, never retry with a
    /// different catalog or a reduced deployment.
    pub async fn settings_only(
        sqlite: Option<&Path>,
        lookup: impl Fn(&str) -> Option<PathBuf>,
    ) -> Option<Self> {
        Self::standalone(sqlite, lookup)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "Storage Settings unavailable until restart");
                None
            })
    }

    /// Use the release's local SQLite volume unless the operator named a
    /// separate directory. Do not silently use ephemeral disk on all-Postgres.
    ///
    /// # Errors
    /// Rejects invalid configuration and failures opening the private catalog.
    pub async fn standalone(
        sqlite: Option<&Path>,
        lookup: impl Fn(&str) -> Option<PathBuf>,
    ) -> Result<Option<Self>, MountError> {
        let archive = lookup(ARCHIVE);
        let slots = lookup(S3);
        let directory = match (lookup(DIRECTORY), sqlite) {
            (Some(path), _) => path,
            (None, Some(file)) => tokio::fs::canonicalize(file)
                .await?
                .with_file_name("prism3d-storage"),
            (None, None) if archive.is_none() && slots.is_none() => return Ok(None),
            (None, None) => return Err(MountError::Directory),
        };
        Self::open(directory, Primary::Local, archive, slots)
            .await
            .map(Some)
    }

    /// Open the pre-provisioned managed clip directory, retaining its root
    /// keys, enrollment and admission ceiling across releases. A failed S3
    /// load disables only Settings if Storage confirms no bucket claims.
    ///
    /// # Errors
    /// Rejects failures opening the private catalog or its required deployment.
    pub async fn clips(
        directory: PathBuf,
        archive: Option<PathBuf>,
        quota: Option<u64>,
        slots: Option<PathBuf>,
    ) -> Result<Self, MountError> {
        Self::open(directory, Primary::Clips { quota }, archive, slots).await
    }

    async fn open(
        directory: PathBuf,
        primary: Primary,
        archive: Option<PathBuf>,
        slots: Option<PathBuf>,
    ) -> Result<Self, MountError> {
        let key = primary.key();
        let name = match primary {
            Primary::Local => "Local storage",
            Primary::Clips { .. } => "Timelapses",
        };
        let roots = deployment_roots(&directory, key, archive)?;
        let catalog = directory.join(CATALOG);
        let pause = directory.join(PAUSE_WARNINGS);
        let lock = tokio::task::spawn_blocking(move || lock_directory(&directory, primary))
            .await
            .map_err(io::Error::other)??;
        // A missing marker is the only affirmative start condition. Do not
        // follow a symlink or resume after an inconclusive filesystem check.
        let warnings_suspended = !matches!(
            tokio::fs::symlink_metadata(pause).await,
            Err(error) if error.kind() == ErrorKind::NotFound
        );
        if warnings_suspended {
            tracing::warn!("Storage warning delivery suspended until restart");
        }
        let options = SqliteConnectOptions::new()
            .filename(catalog)
            .create_if_missing(true)
            .busy_timeout(BUSY_TIMEOUT);
        let pool = SqlitePoolOptions::new().connect_with(options).await?;
        let mut registry = LocalRegistry::sqlite(pool, roots).await?;
        if let Primary::Clips { quota: Some(bytes) } = primary {
            registry = registry
                .with_local_quota(key, bytes)
                .map_err(|_invalid| MountError::Quota)?;
        }
        let (registry, settings_available) = configure_buckets(registry, primary, slots).await?;
        let installation = registry.installation().await?;
        match registry.location(installation.initial).await {
            Ok(_) => (),
            Err(RegistryError::Missing) => {
                registry
                    .initialize_fresh_local(installation.initial, key, name)
                    .await?;
            }
            Err(error) => return Err(error.into()),
        }
        Ok(Self {
            registry: Arc::new(registry),
            installation,
            settings_available,
            warnings_suspended,
            warnings: Arc::default(),
            _lock: Arc::new(lock),
        })
    }
}

async fn configure_buckets(
    registry: LocalRegistry,
    primary: Primary,
    slots: Option<PathBuf>,
) -> Result<(LocalRegistry, bool), MountError> {
    let Some(slots) = slots else {
        return Ok((registry, true));
    };
    match deployment::load(slots).await {
        Ok(deployment) => Ok((registry.with_s3(deployment), true)),
        Err(error) => {
            // Only local clips can run with a partial deployment. Even an
            // unfinished enrollment needs the original S3 configuration.
            if matches!(primary, Primary::Local) || registry.has_bucket_claims().await? {
                return Err(error.into());
            }
            tracing::warn!(%error, "Unused S3 deployment failed; Storage Settings unavailable until restart");
            Ok((registry, false))
        }
    }
}

fn deployment_roots(
    directory: &Path,
    key: &str,
    archive: Option<PathBuf>,
) -> Result<BTreeMap<String, PathBuf>, MountError> {
    if !dedicated_path(directory) {
        return Err(MountError::Directory);
    }
    let mut roots = BTreeMap::from([(key.into(), directory.join(key))]);
    if let Some(archive) = archive {
        if !dedicated_path(&archive)
            || archive.starts_with(directory)
            || directory.starts_with(&archive)
        {
            return Err(MountError::Archive);
        }
        // Mapping a mount neither creates nor enrolls it.
        roots.insert("archive".into(), archive);
    }
    Ok(roots)
}

fn dedicated_path(path: &Path) -> bool {
    path.is_absolute()
        && path.parent().is_some()
        && !path.components().any(|part| part == Component::ParentDir)
}

fn create_private(path: &Path) -> io::Result<()> {
    match DirBuilder::new().mode(0o700).create(path) {
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
        result => result,
    }
}

fn lock_directory(path: &Path, primary: Primary) -> io::Result<File> {
    if matches!(primary, Primary::Local) {
        // Validate every parent before creating a child; never follow an
        // intermediate symlink or create a missing volume hierarchy.
        prism3d_storage::directory(path.parent().ok_or(ErrorKind::InvalidInput)?)?;
        create_private(path)?;
    }
    let lock = prism3d_storage::directory(path)?;
    if lock.metadata()?.mode() & 0o077 != 0 {
        return Err(ErrorKind::PermissionDenied.into());
    }
    lock.try_lock()?;
    match path.join(CATALOG).symlink_metadata() {
        Ok(meta) if meta.is_file() && meta.nlink() == 1 => (),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let root = path.join(primary.key());
            if matches!(primary, Primary::Local) {
                create_private(&root)?;
            }
            prism3d_storage::directory(&root)?;
        }
        _ => return Err(ErrorKind::InvalidInput.into()),
    }
    Ok(lock)
}
