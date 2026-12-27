//! Projects holds the private directory lock through startup and serving. Keep
//! keys outside the Library, web root and database, including with PostgreSQL.
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::PathBuf;

use base64::{Engine, engine::general_purpose::STANDARD};
use prism3d_storage::registry::{deployment::secret_directory, publish_new_file};
use prism3d_storage::regular_file;

use crate::community::{self, Registration};
use crate::vault::Vault;
use crate::{Config, Pool, StartError, discover};

pub(crate) struct Mount {
    pub(crate) private: File,
    pub(crate) secrets: PathBuf,
    pub(crate) origin: Option<String>,
}

struct Files {
    mount: Mount,
    secrets: Option<File>,
}

impl Mount {
    fn pin(self) -> Files {
        Files {
            secrets: self.generation(),
            mount: self,
        }
    }

    fn generation(&self) -> Option<File> {
        match secret_directory(&self.secrets) {
            Ok(dir) => Some(dir),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => {
                tracing::warn!(%error, "Could not open the optional connector mount");
                None
            }
        }
    }
}

fn identity(directory: Option<&File>) -> io::Result<Option<(u64, u64)>> {
    let metadata = directory.map(File::metadata).transpose()?;
    Ok(metadata.map(|entry| (entry.dev(), entry.ino())))
}

const SEARCH: &str = "discover.key";
const COMMUNITY: &str = "community.key";
// Standard base64 for the vault's 32 bytes, excluding the optional line ending.
const KEY_LENGTH: u16 = 44;

pub(crate) async fn initialize(
    mut config: Config,
    pool: &Pool,
) -> Result<(Config, Option<Registration>), StartError> {
    let Some(mount) = config.connectors.take() else {
        return Ok((config, None));
    };
    // Treat an unknown inventory like the other startup database checks: let
    // the supervisor retry rather than serving indefinitely without credentials.
    let (search, grants) = tokio::try_join!(
        discover::has_credentials(pool),
        community::has_credentials(pool)
    )
    .map_err(StartError::VerifyDatabase)?;
    let (vault, registration) =
        tokio::task::spawn_blocking(move || mount.pin().load(search, grants))
            .await
            .map_err(io::Error::other)
            .flatten()
            .map_err(StartError::ConnectorMount)?;
    config.vault = vault;
    Ok((config, registration))
}

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("could not access the private connector files")]
    Files(#[from] io::Error),
    #[error("restore the original key for existing credentials")]
    Missing,
    #[error("invalid key file")]
    Invalid,
    #[error("could not generate a key")]
    Random(#[from] getrandom::Error),
    #[error("incomplete or invalid application registration")]
    Registration,
}

impl Files {
    fn load(
        mut self,
        search: bool,
        grants: bool,
    ) -> io::Result<(Option<Vault>, Option<Registration>)> {
        // Kubernetes can unlink a pinned generation's children during a refresh.
        // Retry the entire set, including a missed initial pin, never a single file.
        const MAX_READS: usize = 3;
        for _ in 0..MAX_READS {
            let vault = self.key(SEARCH, search);
            let registration = self.registration(grants, vault.as_ref().ok());
            let current = self.mount.generation();
            if identity(self.secrets.as_ref())? != identity(current.as_ref())? {
                self.secrets = current;
                continue;
            }
            let vault = vault
                .inspect_err(|error| {
                    tracing::warn!(%error, "Hosted search unavailable: check discover.key");
                })
                .ok();
            let registration = registration.unwrap_or_else(|error| {
                tracing::warn!(%error, "MyMiniFactory unavailable: check registration and community.key");
                None
            });
            return Ok((vault, registration));
        }
        Err(io::ErrorKind::Interrupted.into())
    }

    fn key(&self, name: &str, saved: bool) -> Result<Vault, Error> {
        let encoded = match regular_file(&self.mount.private, name.as_ref()) {
            Ok(file) => {
                if file.metadata()?.permissions().mode() & 0o077 != 0 {
                    return Err(Error::Invalid);
                }
                read_line(file, KEY_LENGTH)?
            }
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
            // Upgraded installations can mount the original secret read-only.
            Err(_) if saved => self.secret(name, KEY_LENGTH)?.ok_or(Error::Missing)?,
            Err(_) => {
                let mut bytes = [0; 32];
                getrandom::fill(&mut bytes)?;
                if !publish_new_file(&self.mount.private, name, STANDARD.encode(bytes).as_bytes())?
                {
                    return Err(io::Error::from(io::ErrorKind::AlreadyExists).into());
                }
                return Ok(Vault(bytes));
            }
        };
        Vault::from_base64(&encoded).ok_or(Error::Invalid)
    }

    fn registration(
        &self,
        grants: bool,
        search: Option<&Vault>,
    ) -> Result<Option<Registration>, Error> {
        let id = self.secret("client-id", 256)?;
        let secret = self.secret("client-secret", 4096)?;
        if id.is_none() && secret.is_none() {
            return Ok(None);
        }
        let id = id.ok_or(Error::Registration)?;
        let secret = secret.ok_or(Error::Registration)?;
        let origin = self.mount.origin.as_deref().ok_or(Error::Registration)?;
        let vault = self.key(COMMUNITY, grants)?;
        // A damaged private search key can hide a valid recovery key. Compare
        // against it without ever enabling search from the shadowed mount.
        let recovery = match search {
            None => self
                .secret(SEARCH, KEY_LENGTH)
                .unwrap_or_else(|error| {
                    tracing::warn!(%error, "Could not compare the mounted search recovery key");
                    None
                })
                .and_then(|s| Vault::from_base64(&s)),
            Some(_) => None,
        };
        Registration::configure(id, secret, origin, vault, search.or(recovery.as_ref()))
            .map(Some)
            .ok_or(Error::Registration)
    }

    fn secret(&self, name: &str, limit: u16) -> io::Result<Option<String>> {
        let Some(dir) = &self.secrets else {
            return Ok(None);
        };
        match regular_file(dir, name.as_ref()) {
            Ok(file) => read_line(file, limit).map(Some),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
}

fn read_line(file: File, limit: u16) -> io::Result<String> {
    let mut text = String::new();
    // Allow a final CRLF and read one extra byte to detect truncation.
    file.take(u64::from(limit) + 3).read_to_string(&mut text)?;
    if text.ends_with('\n') {
        text.pop();
        if text.ends_with('\r') {
            text.pop();
        }
    }
    if text.len() > usize::from(limit) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(text)
}

#[cfg(test)]
mod recovery_tests;

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use super::*;

    #[tokio::test]
    async fn a_broken_registration_does_not_disable_hosted_search() {
        let db = crate::test_database::database().await;
        let dir = tempfile::tempdir().unwrap();
        let mount = tempfile::tempdir().unwrap();
        let configure = || {
            Config::default().with_connector_files(
                File::open(dir.path()).unwrap(),
                mount.path().canonicalize().unwrap(),
                Some("https://workshop.example".into()),
            )
        };
        tokio::fs::write(mount.path().join("client-id"), "fixture")
            .await
            .unwrap();
        let (config, registration) = initialize(configure(), &db.pool).await.unwrap();
        assert!(config.vault.is_some());
        assert!(registration.is_none());
        assert!(!dir.path().join(COMMUNITY).exists());

        tokio::fs::write(mount.path().join("client-secret"), "fixture")
            .await
            .unwrap();
        let (config, registration) = initialize(configure(), &db.pool).await.unwrap();
        assert!(config.vault.is_some());
        assert!(registration.is_some());
    }

    #[tokio::test]
    async fn a_failed_inventory_stops_startup_before_creating_keys() {
        let db = crate::test_database::database().await;
        match &db.pool {
            Pool::Postgres(pool) => pool.close().await,
            Pool::Sqlite(_) => db.pool.sqlite().unwrap().close().await,
        }
        let dir = tempfile::tempdir().unwrap();
        let config = Config::default().with_connector_files(
            File::open(dir.path()).unwrap(),
            dir.path().join("absent"),
            None,
        );
        assert!(matches!(
            initialize(config, &db.pool).await,
            Err(StartError::VerifyDatabase(sqlx::Error::PoolClosed))
        ));
        assert!(!dir.path().join(SEARCH).exists());
    }

    #[test]
    fn mounted_secrets_stay_in_one_generation_and_reject_other_links() {
        let dir = tempfile::tempdir().unwrap();
        let mount = tempfile::tempdir().unwrap();
        let path = mount.path().canonicalize().unwrap();
        let generation = path.join("..2026_12_27.001");
        fs::create_dir(&generation).unwrap();
        fs::write(generation.join("client-id"), "first").unwrap();
        symlink("..2026_12_27.001", path.join("..data")).unwrap();
        let pin = || {
            Mount {
                private: File::open(dir.path()).unwrap(),
                secrets: path.clone(),
                origin: None,
            }
            .pin()
        };
        let files = pin();
        fs::remove_file(path.join("..data")).unwrap();
        symlink(dir.path(), path.join("..data")).unwrap();
        assert!(pin().secrets.is_none());
        assert_eq!(
            files.secret("client-id", 256).unwrap().as_deref(),
            Some("first")
        );
        fs::write(path.join("outside"), "not a credential").unwrap();
        symlink("../outside", generation.join("client-secret")).unwrap();
        for (name, expected) in [
            ("client-secret", io::ErrorKind::InvalidData),
            ("../outside", io::ErrorKind::InvalidInput),
        ] {
            assert_eq!(files.secret(name, 256).unwrap_err().kind(), expected);
        }
    }

    #[test]
    fn untrusted_files_never_create_or_replace_a_key() {
        let dir = tempfile::tempdir().unwrap();
        let files = Mount {
            private: File::open(dir.path()).unwrap(),
            secrets: dir.path().join("absent"),
            origin: None,
        }
        .pin();
        let key = dir.path().join(SEARCH);
        symlink("absent", &key).unwrap();
        assert!(matches!(files.key(SEARCH, false), Err(Error::Files(_))));
        assert!(key.is_symlink());
        fs::remove_file(&key).unwrap();
        fs::write(&key, "broken").unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(matches!(files.key(SEARCH, false), Err(Error::Invalid)));
        assert_eq!(fs::read(&key).unwrap(), b"broken");
    }

    #[test]
    fn registration_requires_both_files_and_uses_an_independent_persistent_key() {
        let dir = tempfile::tempdir().unwrap();
        let mount = tempfile::tempdir().unwrap();
        let files = Mount {
            private: File::open(dir.path()).unwrap(),
            secrets: mount.path().canonicalize().unwrap(),
            origin: Some("https://workshop.example".into()),
        }
        .pin();
        let search = files.key(SEARCH, false).unwrap();
        fs::write(mount.path().join("client-id"), "fixture\r\n").unwrap();
        assert!(matches!(
            files.registration(false, Some(&search)),
            Err(Error::Registration)
        ));
        let secret = mount.path().join("client-secret");
        fs::create_dir(&secret).unwrap();
        assert!(matches!(
            files.registration(false, Some(&search)),
            Err(Error::Files(_))
        ));
        fs::remove_dir(&secret).unwrap();
        fs::write(&secret, "x".repeat(4097)).unwrap();
        assert!(matches!(
            files.registration(false, Some(&search)),
            Err(Error::Files(_))
        ));
        fs::write(&secret, "fixture").unwrap();
        assert!(matches!(
            files.registration(true, Some(&search)),
            Err(Error::Missing)
        ));
        assert!(files.registration(false, Some(&search)).unwrap().is_some());
        let grants = files.key(COMMUNITY, true).unwrap();
        assert!(search.0 != grants.0);
        assert!(files.key(COMMUNITY, true).unwrap().0 == grants.0);
        let key = dir.path().join(COMMUNITY);
        fs::set_permissions(key, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(files.key(COMMUNITY, true), Err(Error::Invalid)));
    }
}
