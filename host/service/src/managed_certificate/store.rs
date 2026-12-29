//! One owner-only enrollment record. Only the final filename is read on startup.

use std::fs::{self, DirBuilder, File, TryLockError};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};

use base64::{DecodeError, Engine as _, engine::general_purpose::STANDARD};
use rcgen::KeyPair;
use rustls::pki_types::{CertificateDer, DnsName, InvalidDnsNameError};
use serde::{Deserialize, Serialize};

const RECORD: &str = "enrollment.json";
// The record contains one PKCS#8 key and a single TLS chain, not an issuer database.
const MAX_RECORD_BYTES: u64 = 128 * 1024;

/// Why local enrollment could not be read or changed.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("the managed HTTPS state directory is already in use")]
    InUse,
    #[error("managed HTTPS state requires a private directory and a private regular file")]
    NotPrivate,
    #[error("managed HTTPS enrollment exceeds the storage limit")]
    TooLarge,
    #[error("managed HTTPS enrollment JSON is malformed at line {line}, column {column}")]
    MalformedJson { line: usize, column: usize },
    #[error("the stored workshop DNS name is invalid")]
    Name(#[from] InvalidDnsNameError),
    #[error("managed HTTPS enrollment contains an invalid base64 symbol at offset {0}")]
    EncodingSymbol(usize),
    #[error("managed HTTPS enrollment contains an invalid base64 length ({0})")]
    EncodingLength(usize),
    #[error("managed HTTPS enrollment contains invalid base64 padding")]
    EncodingPadding,
    #[error("the stored TLS key could not be loaded")]
    Key(#[source] rcgen::Error),
    #[error("could not encode managed HTTPS enrollment")]
    Encode(#[source] serde_json::Error),
    #[error("could not access managed HTTPS storage")]
    Io(#[from] io::Error),
}

pub(super) struct Store {
    directory: PathBuf,
    _lock: File,
}

pub(super) struct StoredEnrollment {
    pub name: DnsName<'static>,
    pub key: KeyPair,
    pub chain: Vec<CertificateDer<'static>>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    name: String,
    key: String,
    chain: Vec<String>,
}

impl Store {
    pub fn open(directory: &Path) -> Result<Self, StoreError> {
        match DirBuilder::new().mode(0o700).create(directory) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error.into()),
        }
        let meta = directory.symlink_metadata()?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err(StoreError::NotPrivate);
        }
        let lock = File::open(directory)?;
        match lock.try_lock() {
            Ok(()) => Ok(Self {
                directory: directory.to_owned(),
                _lock: lock,
            }),
            Err(TryLockError::WouldBlock) => Err(StoreError::InUse),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }

    pub fn load(&self) -> Result<Option<StoredEnrollment>, StoreError> {
        let path = self.directory.join(RECORD);
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
            return Err(StoreError::NotPrivate);
        }
        if meta.len() > MAX_RECORD_BYTES {
            return Err(StoreError::TooLarge);
        }
        let mut bytes = Vec::new();
        File::open(path)?
            .take(MAX_RECORD_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_RECORD_BYTES {
            return Err(StoreError::TooLarge);
        }
        // Keep the location, not the parser message, which can echo the secret input.
        let record: Record =
            serde_json::from_slice(&bytes).map_err(|error| StoreError::MalformedJson {
                line: error.line(),
                column: error.column(),
            })?;
        let name = DnsName::try_from(record.name)?;
        let key = KeyPair::try_from(decode(record.key)?.as_slice()).map_err(StoreError::Key)?;
        let chain = record
            .chain
            .into_iter()
            .map(|cert| decode(cert).map(CertificateDer::from))
            .collect::<Result<_, _>>()?;
        Ok(Some(StoredEnrollment { name, key, chain }))
    }

    pub fn save(
        &self,
        name: &DnsName<'_>,
        key: &KeyPair,
        chain: &[CertificateDer<'_>],
    ) -> Result<(), StoreError> {
        let record = Record {
            name: name.as_ref().to_owned(),
            key: STANDARD.encode(key.serialized_der()),
            chain: chain.iter().map(|cert| STANDARD.encode(cert)).collect(),
        };
        let bytes = serde_json::to_vec(&record).map_err(StoreError::Encode)?;
        if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > MAX_RECORD_BYTES {
            return Err(StoreError::TooLarge);
        }
        self.replace(|file| file.write_all(&bytes))
    }

    pub fn clear(&self) -> Result<(), StoreError> {
        match fs::remove_file(self.directory.join(RECORD)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn replace(&self, write: impl FnOnce(&mut File) -> io::Result<()>) -> Result<(), StoreError> {
        let mut temp = tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o600))
            .tempfile_in(&self.directory)?;
        write(temp.as_file_mut())?;
        temp.as_file().sync_all()?;
        // No fallible step after rename: the caller can now publish the same state in memory.
        temp.persist(self.directory.join(RECORD))
            .map_err(|error| error.error)?;
        Ok(())
    }
}

fn decode(value: String) -> Result<Vec<u8>, StoreError> {
    // Decode errors can carry the offending key byte. Keep only the error kind and position.
    STANDARD.decode(value).map_err(|error| match error {
        DecodeError::InvalidByte(offset, _) | DecodeError::InvalidLastSymbol { offset, .. } => {
            StoreError::EncodingSymbol(offset)
        }
        DecodeError::InvalidLength(length) => StoreError::EncodingLength(length),
        DecodeError::InvalidPadding => StoreError::EncodingPadding,
    })
}

#[cfg(test)]
mod tests;
