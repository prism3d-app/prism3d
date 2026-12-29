//! An explicitly enabled local issuance flow. Only the signed public request
//! crosses the issuer boundary; this module has no network adapter.

use std::future::Future;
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
}

/// Why an issuance attempt did not activate a certificate.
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
    #[error("the issued certificate was not activated")]
    Certificate(#[from] rustls::Error),
}

/// By default managed HTTPS is off. The trusted operator must opt in with a
/// registered DNS name before the issuer can receive a signing request.
#[derive(Default)]
pub struct ManagedHttps {
    local: Option<Enrollment>,
}

struct Enrollment {
    certificate: WorkshopCertificate,
    tls_key: KeyPair,
    request: CertificateSigningRequestDer<'static>,
}

impl ManagedHttps {
    /// Prepare this registered name for managed HTTPS without contacting the issuer.
    ///
    /// # Errors
    /// Refuses a second enrollment, invalid trust, or failure to generate the local key or request.
    pub fn opt_in(
        &mut self,
        name: DnsName<'static>,
        roots: Arc<RootCertStore>,
    ) -> Result<(), EnrollmentError> {
        if self.local.is_some() {
            return Err(EnrollmentError::AlreadyOptedIn);
        }
        let mut params = CertificateParams::new(vec![name.as_ref().to_owned()])
            .map_err(EnrollmentError::Request)?;
        params.distinguished_name = DistinguishedName::new();
        let certificate = WorkshopCertificate::new(name, roots)?;
        let tls_key = KeyPair::generate().map_err(EnrollmentError::Key)?;
        let request = params
            .serialize_request(&tls_key)
            .map_err(EnrollmentError::Request)?;
        self.local = Some(Enrollment {
            certificate,
            tls_key,
            request: request.into(),
        });
        Ok(())
    }

    /// Discard local enrollment and stop future issuance. A running attempt
    /// must finish or be cancelled by its owner before opting out.
    pub fn opt_out(&mut self) {
        self.local = None;
    }

    /// Ask the issuer for an initial certificate or a renewal and validate its result locally.
    /// The adapter must do its work within the returned future so the timeout can cancel it.
    ///
    /// # Errors
    /// Returns a disabled, clock, issuer or certificate failure without replacing the previous certificate.
    pub async fn issue<E, F>(
        &mut self,
        issuer: impl FnOnce(CertificateSigningRequestDer<'static>) -> F + Send,
        clock: &impl TimeProvider,
    ) -> Result<(), IssuanceError<E>>
    where
        E: std::error::Error + 'static,
        F: Future<Output = Result<Vec<CertificateDer<'static>>, E>> + Send,
    {
        let local = self.local.as_mut().ok_or(IssuanceError::NotEnabled)?;
        clock
            .current_time()
            .ok_or(IssuanceError::ClockUnavailable)?;
        let chain = tokio::time::timeout(ISSUANCE_TIMEOUT, issuer(local.request.clone()))
            .await?
            .map_err(IssuanceError::Issuer)?;
        // DNS and issuance can take time. Check the clock at activation too.
        let now = clock
            .current_time()
            .ok_or(IssuanceError::ClockUnavailable)?;
        let key = PrivateKeyDer::Pkcs8(local.tls_key.serialize_der().into());
        local.certificate.activate(chain, key, now)?;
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
