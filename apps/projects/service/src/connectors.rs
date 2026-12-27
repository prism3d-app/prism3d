//! Projects holds the private directory lock through startup and serving. Keep
//! keys outside the Library, web root and database, including with PostgreSQL.
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

use base64::{Engine, engine::general_purpose::STANDARD};
use prism3d_storage::{registry::publish_new_file, regular_file};

use crate::community::{self, Registration};
use crate::vault::Vault;
use crate::{Config, Pool, discover};

pub(crate) struct Files {
    pub(crate) private: File,
    pub(crate) secrets: PathBuf,
    pub(crate) origin: Option<String>,
}

const SEARCH: &str = "discover.key";
const COMMUNITY: &str = "community.key";
// Standard base64 for the vault's 32 bytes, excluding the optional line ending.
const KEY_LENGTH: u16 = 44;

pub(crate) async fn initialize(mut config: Config, pool: &Pool) -> (Config, Option<Registration>) {
    let Some(files) = config.connectors.take() else {
        return (config, None);
    };
    let (search, grants) = tokio::join!(
        discover::has_credentials(pool),
        community::has_credentials(pool)
    );
    // A failed inventory must never be treated as an empty database.
    let loaded = tokio::task::spawn_blocking(move || {
        let vault = match files.key(SEARCH, search) {
            Ok(vault) => Some(vault),
            Err(error) => {
                tracing::warn!(%error, "Hosted search unavailable: check discover.key");
                None
            }
        };
        let registration = files.registration(grants, vault.as_ref()).unwrap_or_else(|error| {
            tracing::warn!(%error, "MyMiniFactory unavailable: check registration and community.key");
            None
        });
        (vault, registration)
    })
    .await;
    match loaded {
        Ok((vault, registration)) => {
            config.vault = vault;
            (config, registration)
        }
        Err(error) => {
            tracing::error!(%error, "Could not initialize Projects connectors");
            (config, None)
        }
    }
}

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("could not check for existing credentials")]
    Inventory(#[from] sqlx::Error),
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
    fn key(&self, name: &str, saved: Result<bool, sqlx::Error>) -> Result<Vault, Error> {
        let saved = saved?;
        let encoded = match regular_file(&self.private, name.as_ref()) {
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
                if !publish_new_file(&self.private, name, STANDARD.encode(bytes).as_bytes())? {
                    return Err(io::Error::from(io::ErrorKind::AlreadyExists).into());
                }
                return Ok(Vault(bytes));
            }
        };
        Vault::from_base64(&encoded).ok_or(Error::Invalid)
    }

    fn registration(
        &self,
        grants: Result<bool, sqlx::Error>,
        search: Option<&Vault>,
    ) -> Result<Option<Registration>, Error> {
        let id = self.secret("client-id", 256)?;
        let secret = self.secret("client-secret", 4096)?;
        if id.is_none() && secret.is_none() {
            return Ok(None);
        }
        let id = id.ok_or(Error::Registration)?;
        let secret = secret.ok_or(Error::Registration)?;
        let origin = self.origin.as_deref().ok_or(Error::Registration)?;
        let vault = self.key(COMMUNITY, grants)?;
        Registration::configure(id, secret, origin, vault, search)
            .map(Some)
            .ok_or(Error::Registration)
    }

    // Only the trusted, read-only deployment mount uses projected Secret symlinks.
    fn secret(&self, name: &str, limit: u16) -> io::Result<Option<String>> {
        match File::open(self.secrets.join(name)) {
            Ok(file) => read_line(file, limit).map(Some),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
}

fn read_line(file: File, limit: u16) -> io::Result<String> {
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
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
                mount.path().to_owned(),
                Some("https://workshop.example".into()),
            )
        };
        fs::write(mount.path().join("client-id"), "fixture").unwrap();
        let (config, registration) = initialize(configure(), &db.pool).await;
        assert!(config.vault.is_some());
        assert!(registration.is_none());
        assert!(!dir.path().join(COMMUNITY).exists());

        fs::write(mount.path().join("client-secret"), "fixture").unwrap();
        let (config, registration) = initialize(configure(), &db.pool).await;
        assert!(config.vault.is_some());
        assert!(registration.is_some());
    }

    #[test]
    fn failed_inventory_or_untrusted_files_never_create_or_replace_a_key() {
        let dir = tempfile::tempdir().unwrap();
        let files = Files {
            private: File::open(dir.path()).unwrap(),
            secrets: dir.path().join("absent"),
            origin: None,
        };
        let key = dir.path().join(SEARCH);
        assert!(matches!(
            files.key(SEARCH, Err(sqlx::Error::PoolClosed)),
            Err(Error::Inventory(_))
        ));
        assert!(!key.exists());
        symlink("absent", &key).unwrap();
        assert!(matches!(files.key(SEARCH, Ok(false)), Err(Error::Files(_))));
        assert!(key.is_symlink());
        fs::remove_file(&key).unwrap();
        fs::write(&key, "broken").unwrap();
        fs::set_permissions(&key, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(matches!(files.key(SEARCH, Ok(false)), Err(Error::Invalid)));
        assert_eq!(fs::read(&key).unwrap(), b"broken");
    }

    #[test]
    fn registration_requires_both_files_and_uses_an_independent_persistent_key() {
        let dir = tempfile::tempdir().unwrap();
        let mount = tempfile::tempdir().unwrap();
        let files = Files {
            private: File::open(dir.path()).unwrap(),
            secrets: mount.path().to_owned(),
            origin: Some("https://workshop.example".into()),
        };
        let search = files.key(SEARCH, Ok(false)).unwrap();
        fs::write(mount.path().join("client-id"), "fixture\r\n").unwrap();
        assert!(matches!(
            files.registration(Ok(false), Some(&search)),
            Err(Error::Registration)
        ));
        let secret = mount.path().join("client-secret");
        fs::create_dir(&secret).unwrap();
        assert!(matches!(
            files.registration(Ok(false), Some(&search)),
            Err(Error::Files(_))
        ));
        fs::remove_dir(&secret).unwrap();
        fs::write(&secret, "x".repeat(4097)).unwrap();
        assert!(matches!(
            files.registration(Ok(false), Some(&search)),
            Err(Error::Files(_))
        ));
        fs::write(&secret, "fixture").unwrap();
        assert!(matches!(
            files.registration(Ok(true), Some(&search)),
            Err(Error::Missing)
        ));
        assert!(
            files
                .registration(Ok(false), Some(&search))
                .unwrap()
                .is_some()
        );
        let grants = files.key(COMMUNITY, Ok(true)).unwrap();
        assert!(search.0 != grants.0);
        assert!(files.key(COMMUNITY, Ok(true)).unwrap().0 == grants.0);
        let key = dir.path().join(COMMUNITY);
        fs::set_permissions(key, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            files.key(COMMUNITY, Ok(true)),
            Err(Error::Invalid)
        ));
    }
}
