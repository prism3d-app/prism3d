use std::{
    collections::{BTreeMap, HashSet},
    io,
    net::SocketAddr,
    path::{Path, PathBuf},
    time::Duration,
};

use serde::Deserialize;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous};
use thiserror::Error;
use uuid::Uuid;

use super::{
    InputError, WorkshopOrigin, broker_issuer,
    files::{Files, SigningKeyFile},
    installation, separate_hosts,
};
use crate::hosted_approval::{
    ServerTime, TrustError,
    broker::{
        ApprovalSigner, BrokerStore, BrokerStoreError, RegisteredWorkshop,
        http::{BrokerHttp, BrokerHttpError, InstallationRegistration, ProviderClient},
    },
};

/// Bound pool acquisition and a writer waiting for the broker's single SQLite file.
const DATABASE_WAIT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BrokerFile {
    bind: SocketAddr,
    broker_origin: String,
    sqlite_path: PathBuf,
    result_signing_key: SigningKeyFile,
    providers: ProvidersFile,
    verified_workshops: Vec<VerifiedWorkshopFile>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProvidersFile {
    google: ProviderFile,
    github: ProviderFile,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProviderFile {
    client_id: String,
    client_secret_file: PathBuf,
}

impl ProviderFile {
    fn read(
        self,
        files: &Files<'_>,
        provider: &'static str,
    ) -> Result<ProviderClient, PrivateBrokerError> {
        let secret = files.credential(&self.client_secret_file, provider)?;
        let secret = secret.trim();
        if !credential_value(&self.client_id) || !credential_value(secret) {
            return Err(PrivateBrokerError::ProviderCredentials { provider });
        }
        Ok(ProviderClient::new(self.client_id, secret.to_owned()))
    }
}

fn credential_value(input: &str) -> bool {
    !input.is_empty() && input.bytes().all(|byte| byte.is_ascii_graphic())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerifiedWorkshopFile {
    installation_id: Uuid,
    workshop_origin: String,
    public_keys: BTreeMap<String, PathBuf>,
}

/// Validated startup inputs for a single private, loopback-only broker process.
pub struct PrivateBrokerConfig {
    bind: SocketAddr,
    sqlite_path: PathBuf,
    signer: ApprovalSigner,
    registrations: Vec<InstallationRegistration>,
    google: ProviderClient,
    github: ProviderClient,
}

impl PrivateBrokerConfig {
    /// Load the result signer, provider credentials and independently verified static registry.
    ///
    /// # Errors
    /// Refuses incomplete or invalid configuration before opening a database or listener.
    pub fn read(path: &Path) -> Result<Self, PrivateBrokerError> {
        let (files, input): (_, BrokerFile) = Files::read(path)?;
        if !input.bind.ip().is_loopback() {
            return Err(PrivateBrokerError::Bind);
        }
        let sqlite_path = files.path(&input.sqlite_path, "sqlite_path")?;
        if sqlite_path
            .file_name()
            .is_none_or(|name| name == ":memory:")
        {
            return Err(PrivateBrokerError::DatabasePath);
        }
        let issuer = broker_issuer(&input.broker_origin)?;
        let signing = files.signing(input.result_signing_key, "result_signing_key")?;
        let registrations =
            registrations(&files, input.verified_workshops, &issuer, &signing.public)?;
        let signer = ApprovalSigner::new(issuer, signing.key_id, signing.encoding)?;
        Ok(Self {
            bind: input.bind,
            sqlite_path,
            signer,
            registrations,
            google: input
                .providers
                .google
                .read(&files, "providers.google.client_secret_file")?,
            github: input
                .providers
                .github
                .read(&files, "providers.github.client_secret_file")?,
        })
    }

    /// Return the configured loopback listen address; a trusted proxy owns external HTTPS.
    #[must_use]
    pub fn bind(&self) -> SocketAddr {
        self.bind
    }

    /// Open the private SQLite file, run the broker's migrations, and build its HTTP router.
    ///
    /// # Errors
    /// Refuses a file owned by another service, or returns an error opening the store or router.
    pub async fn into_http(
        self,
        clock: impl Fn() -> ServerTime + Send + Sync + 'static,
    ) -> Result<BrokerHttp, PrivateBrokerError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(DATABASE_WAIT)
            .connect_with(database_options(&self.sqlite_path).await?)
            .await
            .map_err(PrivateBrokerError::DatabaseOpen)?;
        Ok(BrokerHttp::new(
            BrokerStore::open(pool).await?,
            self.signer,
            self.registrations,
            self.google,
            self.github,
            clock,
        )?)
    }
}

fn registrations(
    files: &Files<'_>,
    entries: Vec<VerifiedWorkshopFile>,
    issuer: &url::Url,
    signer: &p256::PublicKey,
) -> Result<Vec<InstallationRegistration>, PrivateBrokerError> {
    if entries.is_empty() {
        return Err(PrivateBrokerError::EmptyRegistry);
    }
    let mut seen = HashSet::new();
    entries
        .into_iter()
        .map(|entry| {
            let id = installation(entry.installation_id)?;
            if !seen.insert(id) {
                return Err(PrivateBrokerError::DuplicateRegistration);
            }
            let origin = WorkshopOrigin::parse(&entry.workshop_origin)?;
            separate_hosts(issuer, &origin)?;
            let keys =
                files.verification(entry.public_keys, "verified_workshops.public_keys", signer)?;
            Ok(InstallationRegistration::new(
                RegisteredWorkshop::verified(id, origin),
                keys,
            )?)
        })
        .collect()
}

async fn database_options(path: &Path) -> Result<SqliteConnectOptions, PrivateBrokerError> {
    // Put SQLite and any journal files in a directory controlled by the operator.
    let mut file = tokio::fs::OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    file.mode(0o600);
    match file.open(path).await {
        Ok(_) => {}
        Err(source) if source.kind() == io::ErrorKind::AlreadyExists => {}
        Err(source) => return Err(PrivateBrokerError::DatabaseFile(source)),
    }
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(PrivateBrokerError::DatabaseFile)?;
    if !metadata.is_file() {
        return Err(PrivateBrokerError::DatabasePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(PrivateBrokerError::DatabasePermissions);
        }
    }
    Ok(SqliteConnectOptions::new()
        .filename(path)
        .foreign_keys(true)
        .busy_timeout(DATABASE_WAIT)
        .synchronous(SqliteSynchronous::Full))
}

/// Why the private broker rejected its operator inputs or failed to open its store.
#[derive(Debug, Error)]
pub enum PrivateBrokerError {
    #[error(transparent)]
    Input(#[from] InputError),
    #[error(transparent)]
    WorkshopOrigin(#[from] TrustError),
    #[error("bind must be a loopback IP and port; external HTTPS belongs to the trusted proxy")]
    Bind,
    #[error("sqlite_path must name a persistent, private broker SQLite file")]
    DatabasePath,
    #[error("sqlite_path must not grant permissions to group or other users")]
    DatabasePermissions,
    #[error("could not prepare sqlite_path: {0}")]
    DatabaseFile(#[source] io::Error),
    #[error("could not open the broker's SQLite pool")]
    DatabaseOpen(#[source] sqlx::Error),
    #[error("verified_workshops must contain at least one independently verified registration")]
    EmptyRegistry,
    #[error("verified_workshops contains a duplicate installation_id")]
    DuplicateRegistration,
    #[error("{provider} or its client_id is empty or malformed")]
    ProviderCredentials { provider: &'static str },
    #[error(transparent)]
    Store(#[from] BrokerStoreError),
    #[error(transparent)]
    Http(#[from] BrokerHttpError),
}

#[cfg(test)]
mod tests;
