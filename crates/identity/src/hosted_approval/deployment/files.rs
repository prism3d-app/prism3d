use std::{
    collections::BTreeMap,
    fmt,
    fs::File,
    io::{self, Read},
    ops::Range,
    path::{Path, PathBuf},
};

use jsonwebtoken::{DecodingKey, EncodingKey};
use p256::{
    PublicKey, SecretKey,
    elliptic_curve::sec1::ToSec1Point,
    pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey},
};
use serde::{Deserialize, de::DeserializeOwned};
use thiserror::Error;

use super::TrustError;

/// This configuration is an operator handoff, not a hosted registration service.
const CONFIG_BYTES: u64 = 64 * 1024;
/// One P-256 PEM or OAuth client secret fits well under this bound.
const CREDENTIAL_BYTES: u64 = 16 * 1024;

pub(super) struct Files<'a> {
    directory: &'a Path,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SigningKeyFile {
    key_id: String,
    private_key_file: PathBuf,
}

pub(super) struct SigningKey {
    pub key_id: String,
    pub encoding: EncodingKey,
    pub public: PublicKey,
}

impl fmt::Debug for SigningKey {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("SigningKey").finish_non_exhaustive()
    }
}

impl<'a> Files<'a> {
    pub(super) fn read<T: DeserializeOwned>(path: &'a Path) -> Result<(Self, T), InputError> {
        let field = "configuration file";
        check_path(path, field)?;
        let text = read_text(path, field, CONFIG_BYTES)?;
        // TOML diagnostics can include the source text, e.g. an accidentally pasted credential.
        let input = toml::from_str(&text).map_err(|err| InputError::Toml(err.span()))?;
        Ok((
            Self {
                directory: path.parent().unwrap_or_else(|| Path::new(".")),
            },
            input,
        ))
    }

    pub(super) fn path(&self, path: &Path, field: &'static str) -> Result<PathBuf, InputError> {
        check_path(path, field)?;
        Ok(self.directory.join(path))
    }

    pub(super) fn credential(
        &self,
        path: &Path,
        field: &'static str,
    ) -> Result<String, InputError> {
        read_text(&self.path(path, field)?, field, CREDENTIAL_BYTES)
    }

    pub(super) fn signing(
        &self,
        entry: SigningKeyFile,
        field: &'static str,
    ) -> Result<SigningKey, InputError> {
        let pem = self.credential(&entry.private_key_file, field)?;
        let key = SecretKey::from_pkcs8_pem(&pem)
            .map_err(|source| InputError::PrivateKey { field, source })?;
        let der = key
            .to_pkcs8_der()
            .map_err(|source| InputError::PrivateKey { field, source })?;
        Ok(SigningKey {
            key_id: entry.key_id,
            encoding: EncodingKey::from_ec_der(der.as_bytes()),
            public: key.public_key(),
        })
    }

    pub(super) fn verification(
        &self,
        entries: BTreeMap<String, PathBuf>,
        field: &'static str,
        signer: &PublicKey,
    ) -> Result<BTreeMap<String, DecodingKey>, InputError> {
        entries
            .into_iter()
            .map(|(id, path)| {
                let pem = self.credential(&path, field)?;
                let public = PublicKey::from_public_key_pem(&pem)
                    .map_err(|source| InputError::PublicKey { field, source })?;
                if &public == signer {
                    return Err(InputError::SharedSigningKey { field });
                }
                let point = public.to_sec1_point(false);
                Ok((id, DecodingKey::from_ec_der(point.as_bytes())))
            })
            .collect()
    }
}

fn check_path(path: &Path, field: &'static str) -> Result<(), InputError> {
    if path.as_os_str().to_string_lossy().trim().is_empty() {
        return Err(InputError::EmptyPath { field });
    }
    Ok(())
}

fn read_text(path: &Path, field: &'static str, limit: u64) -> Result<String, InputError> {
    let file_error = |source| InputError::File { field, source };
    if !std::fs::metadata(path).map_err(file_error)?.is_file() {
        return Err(InputError::NotFile { field });
    }
    let mut text = String::new();
    let read = File::open(path)
        .map_err(file_error)?
        .take(limit + 1)
        .read_to_string(&mut text)
        .map_err(file_error)?;
    if u64::try_from(read).is_ok_and(|bytes| bytes > limit) {
        return Err(InputError::TooLarge { field });
    }
    Ok(text)
}

/// A malformed or unavailable trusted input. Diagnostics omit input values and file contents.
#[derive(Debug, Error)]
pub enum InputError {
    #[error("configuration is not in the expected TOML format (byte range: {0:?})")]
    Toml(Option<Range<usize>>),
    #[error("{field} must name a file")]
    EmptyPath { field: &'static str },
    #[error("cannot read {field}: {source}")]
    File {
        field: &'static str,
        #[source]
        source: io::Error,
    },
    #[error("{field} is not a regular file")]
    NotFile { field: &'static str },
    #[error("{field} exceeds the allowed size")]
    TooLarge { field: &'static str },
    #[error("{field} must reference a P-256 PKCS#8 private key in PEM format")]
    PrivateKey {
        field: &'static str,
        #[source]
        source: p256::pkcs8::Error,
    },
    #[error("{field} must reference a P-256 public key in SubjectPublicKeyInfo PEM format")]
    PublicKey {
        field: &'static str,
        #[source]
        source: p256::pkcs8::spki::Error,
    },
    #[error("{field} must not share the local signing key")]
    SharedSigningKey { field: &'static str },
    #[error("installation_id must not be the nil UUID")]
    InstallationId,
    #[error("broker_origin must be an exact HTTPS origin on a hostname")]
    BrokerOrigin(#[source] TrustError),
    #[error("broker_origin is not a URL")]
    BrokerUrl(#[source] url::ParseError),
    #[error("the broker and Workshop must use different hostnames")]
    SharedHostname,
}
