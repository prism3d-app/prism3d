//! Explicit, out-of-band operator trust for the Workshop and private broker.

mod broker;
mod files;

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::Deserialize;
use thiserror::Error;
use url::Url;
use uuid::Uuid;

use super::{
    BrokerTrust, HostedApprovals, InstallationId, InstallationKey, TrustError, WorkshopOrigin,
    broker::http::POLL_PATH,
};
use files::{Files, SigningKeyFile};

pub use broker::{PrivateBrokerConfig, PrivateBrokerError};
pub use files::InputError;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkshopFile {
    installation_id: Uuid,
    workshop_origin: String,
    broker_origin: String,
    installation_signing_key: SigningKeyFile,
    broker_public_keys: BTreeMap<String, PathBuf>,
}

/// Load one already verified registration and its dedicated signing key from trusted files.
///
/// This reads no remote metadata and does not register or verify ownership of the origin.
///
/// # Errors
/// Refuses invalid inputs, a different externally configured Workshop origin, or unusable keys.
pub fn workshop_registration(
    path: &Path,
    external_origin: &str,
) -> Result<HostedApprovals, WorkshopRegistrationError> {
    let (files, input): (_, WorkshopFile) = Files::read(path)?;
    let origin = WorkshopOrigin::parse(&input.workshop_origin)?;
    if origin.as_str() != external_origin {
        return Err(WorkshopRegistrationError::OriginMismatch);
    }
    let issuer = broker_issuer(&input.broker_origin)?;
    separate_hosts(&issuer, &origin)?;
    let installation = installation(input.installation_id)?;
    let signing = files.signing(input.installation_signing_key, "installation_signing_key")?;
    let keys = files.verification(
        input.broker_public_keys,
        "broker_public_keys",
        &signing.public,
    )?;
    let mut poll_endpoint = issuer.clone();
    poll_endpoint.set_path(POLL_PATH);
    Ok(HostedApprovals::new(
        installation,
        origin,
        InstallationKey::new(signing.key_id, signing.encoding)?,
        BrokerTrust::new(issuer, poll_endpoint, keys)?,
    ))
}

fn installation(id: Uuid) -> Result<InstallationId, InputError> {
    if id.is_nil() {
        return Err(InputError::InstallationId);
    }
    Ok(InstallationId::from_uuid(id))
}

fn broker_issuer(origin: &str) -> Result<Url, InputError> {
    // Both roles use a canonical, externally configured HTTPS origin on a hostname.
    WorkshopOrigin::parse(origin).map_err(InputError::BrokerOrigin)?;
    Url::parse(origin).map_err(InputError::BrokerUrl)
}

fn separate_hosts(issuer: &Url, workshop: &WorkshopOrigin) -> Result<(), InputError> {
    // Host-only cookies are not isolated by port.
    if Url::parse(workshop.as_str()).is_ok_and(|url| issuer.host() != url.host()) {
        Ok(())
    } else {
        Err(InputError::SharedHostname)
    }
}

/// Why the Workshop refused an explicitly configured hosted registration.
#[derive(Debug, Error)]
pub enum WorkshopRegistrationError {
    #[error(transparent)]
    Input(#[from] InputError),
    #[error(transparent)]
    Trust(#[from] TrustError),
    #[error("workshop_origin must exactly match the configured Workshop public origin")]
    OriginMismatch,
}
