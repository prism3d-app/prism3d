//! An explicitly enabled local issuance flow. Only the signed public request
//! crosses the issuer boundary; this module has no network adapter.

use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use rcgen::{CertificateParams, DistinguishedName, KeyPair};
use rustls::RootCertStore;
use rustls::pki_types::{
    CertificateDer, CertificateSigningRequestDer, DnsName, PrivateKeyDer, UnixTime,
};
use rustls::sign::CertifiedKey;
use rustls::time_provider::TimeProvider;

use super::WorkshopCertificate;
use super::store::{Store, StoreError, StoredEnrollment};

// Bound one issuer attempt so a stalled adapter cannot hold enrollment open indefinitely.
const ISSUANCE_TIMEOUT: Duration = Duration::from_secs(120);

/// Why the operator's local enrollment could not start.
#[derive(Debug, thiserror::Error)]
pub enum EnrollmentError {
    #[error("managed HTTPS is already enabled")]
    AlreadyOptedIn,
    #[error("cannot configure certificate trust")]
    Trust(#[from] rustls::client::VerifierBuilderError),
    #[error("cannot generate the local TLS key")]
    Key(#[source] rcgen::Error),
    #[error("cannot create the public signing request")]
    Request(#[source] rcgen::Error),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Why stored enrollment could not be restored.
#[derive(Debug, thiserror::Error)]
pub enum RestoreError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("could not restore local enrollment")]
    Enrollment(#[from] EnrollmentError),
    #[error("the stored certificate was not activated")]
    Certificate(#[from] rustls::Error),
}

/// Why the issuer did not supply a chain.
#[derive(Debug, thiserror::Error)]
pub enum IssuanceError<E: std::error::Error + 'static> {
    #[error("the operator has not enabled managed HTTPS")]
    NotEnabled,
    #[error("the workshop time is unavailable")]
    ClockUnavailable,
    #[error("certificate issuance did not finish in time")]
    TimedOut(#[from] tokio::time::error::Elapsed),
    #[error("the issuer did not supply a certificate")]
    Issuer(#[source] E),
}

/// Why an issuer response did not become active.
#[derive(Debug, thiserror::Error)]
pub enum ActivationError {
    #[error("the operator has not enabled managed HTTPS")]
    NotEnabled,
    #[error("the workshop time is unavailable")]
    ClockUnavailable,
    #[error("the issued certificate was not activated")]
    Certificate(#[from] rustls::Error),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// By default managed HTTPS is off. The trusted operator must opt in with a
/// registered DNS name before the issuer can receive a signing request.
pub struct ManagedHttps {
    store: Store,
    roots: Arc<RootCertStore>,
    local: Option<Enrollment>,
}

struct Enrollment {
    name: DnsName<'static>,
    certificate: WorkshopCertificate,
    tls_key: KeyPair,
    request: CertificateSigningRequestDer<'static>,
}

impl Enrollment {
    fn new(
        name: DnsName<'static>,
        roots: Arc<RootCertStore>,
        tls_key: KeyPair,
    ) -> Result<Self, EnrollmentError> {
        let certificate = WorkshopCertificate::new(name.clone(), roots)?;
        let mut params = CertificateParams::new(vec![name.as_ref().to_owned()])
            .map_err(EnrollmentError::Request)?;
        params.distinguished_name = DistinguishedName::new();
        let request = params
            .serialize_request(&tls_key)
            .map_err(EnrollmentError::Request)?;
        Ok(Self {
            name,
            certificate,
            tls_key,
            request: request.into(),
        })
    }

    fn key_der(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(self.tls_key.serialize_der().into())
    }
}

impl ManagedHttps {
    /// Open the dedicated state directory under a trusted local parent.
    /// This takes an exclusive lock until the manager is dropped. File I/O
    /// methods on this type must run on a blocking worker or outside async code.
    ///
    /// # Errors
    /// Refuses inaccessible, non-private, or invalid stored enrollment. An expired
    /// chain is not activated, but enrollment is retained so that renewal can recover it.
    pub fn open(
        directory: &Path,
        roots: Arc<RootCertStore>,
        now: UnixTime,
    ) -> Result<Self, RestoreError> {
        let store = Store::open(directory)?;
        let local = store
            .load()?
            .map(|record| Self::restore(record, roots.clone(), now))
            .transpose()?;
        Ok(Self {
            store,
            roots,
            local,
        })
    }

    fn restore(
        record: StoredEnrollment,
        roots: Arc<RootCertStore>,
        now: UnixTime,
    ) -> Result<Enrollment, RestoreError> {
        let mut local = Enrollment::new(record.name, roots, record.key)?;
        if !record.chain.is_empty() {
            let key = local.key_der();
            local.certificate.restore(record.chain, key, now)?;
        }
        Ok(local)
    }

    /// Prepare this registered name for managed HTTPS without contacting the issuer.
    ///
    /// # Errors
    /// Refuses a second enrollment, invalid trust, or failure to generate the local key or request.
    pub fn opt_in(&mut self, name: DnsName<'static>) -> Result<(), EnrollmentError> {
        if self.local.is_some() {
            return Err(EnrollmentError::AlreadyOptedIn);
        }
        let tls_key = KeyPair::generate().map_err(EnrollmentError::Key)?;
        let local = Enrollment::new(name, self.roots.clone(), tls_key)?;
        self.store.save(&local.name, &local.tls_key, &[])?;
        self.local = Some(local);
        Ok(())
    }

    /// Discard local enrollment and stop future issuance, including after restart.
    ///
    /// # Errors
    /// If deleting enrolled state fails, keep it active and report the failure.
    pub fn opt_out(&mut self) -> Result<(), StoreError> {
        if self.local.is_some() {
            self.store.clear()?;
            self.local = None;
        }
        Ok(())
    }

    /// Ask the issuer for an initial certificate or renewal, without modifying local state.
    /// The adapter must do its work within the returned future so the timeout can cancel it.
    ///
    /// # Errors
    /// Returns a disabled, clock or issuer failure.
    pub async fn request<E, F>(
        &self,
        issuer: impl FnOnce(CertificateSigningRequestDer<'static>) -> F + Send,
        clock: &impl TimeProvider,
    ) -> Result<Vec<CertificateDer<'static>>, IssuanceError<E>>
    where
        E: std::error::Error + 'static,
        F: Future<Output = Result<Vec<CertificateDer<'static>>, E>> + Send,
    {
        let local = self.local.as_ref().ok_or(IssuanceError::NotEnabled)?;
        clock
            .current_time()
            .ok_or(IssuanceError::ClockUnavailable)?;
        tokio::time::timeout(ISSUANCE_TIMEOUT, issuer(local.request.clone()))
            .await?
            .map_err(IssuanceError::Issuer)
    }

    /// Validate and persist the response before publishing it in memory.
    ///
    /// # Errors
    /// Disabled, invalid or unwriteable enrollment leaves the previous state unchanged.
    pub fn activate(
        &mut self,
        chain: Vec<CertificateDer<'static>>,
        clock: &impl TimeProvider,
    ) -> Result<(), ActivationError> {
        let local = self.local.as_mut().ok_or(ActivationError::NotEnabled)?;
        // DNS and issuance can take time. Check the clock at activation too.
        let now = clock
            .current_time()
            .ok_or(ActivationError::ClockUnavailable)?;
        let candidate = local.certificate.validate(chain, local.key_der(), now)?;
        self.store
            .save(&local.name, &local.tls_key, &candidate.cert)?;
        local.certificate.active = Some(Arc::new(candidate));
        Ok(())
    }

    /// Return only a currently valid certificate, or no certificate while disabled or awaiting issuance.
    ///
    /// # Errors
    /// Refuses a previously issued certificate that is no longer valid.
    pub fn current(&self, now: UnixTime) -> Result<Option<Arc<CertifiedKey>>, rustls::Error> {
        match &self.local {
            Some(local) => local.certificate.current(now),
            None => Ok(None),
        }
    }
}
