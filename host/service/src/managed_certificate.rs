//! Validate an issued certificate before making it available for managed workshop HTTPS.
//! DNS registration, persistent custody and listener activation are separate.

mod issuance;

use std::sync::Arc;

use rustls::client::{VerifierBuilderError, WebPkiServerVerifier, danger::ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, DnsName, PrivateKeyDer, ServerName, UnixTime};
use rustls::sign::CertifiedKey;
use rustls::{Error, RootCertStore};

pub use issuance::{EnrollmentError, IssuanceError, ManagedHttps};

/// The active local certificate for one installation's registered DNS name.
///
/// The provisioner serializes updates through this slot. An invalid renewal
/// never replaces the current certificate and an expired certificate is not
/// available for a new TLS listener or handshake.
pub struct WorkshopCertificate {
    name: ServerName<'static>,
    provider: Arc<CryptoProvider>,
    verifier: Arc<WebPkiServerVerifier>,
    active: Option<Arc<CertifiedKey>>,
}

impl WorkshopCertificate {
    /// Start without a certificate and use only the specified issuer trust roots.
    ///
    /// # Errors
    /// Refuses an empty set of trust roots.
    pub fn new(
        name: DnsName<'static>,
        roots: Arc<RootCertStore>,
    ) -> Result<Self, VerifierBuilderError> {
        #[expect(
            deprecated,
            reason = "use the Host's existing ring TLS provider explicitly"
        )]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let verifier =
            WebPkiServerVerifier::builder_with_provider(roots, provider.clone()).build()?;
        Ok(Self {
            name: ServerName::DnsName(name),
            provider,
            verifier,
            active: None,
        })
    }

    /// Replace the active certificate only after verifying the chain, name, time and local key.
    ///
    /// # Errors
    /// Refuses an untrusted or invalid chain or a missing, invalid or mismatched private key.
    pub fn activate(
        &mut self,
        chain: Vec<CertificateDer<'static>>,
        private_key: PrivateKeyDer<'static>,
        now: UnixTime,
    ) -> Result<(), Error> {
        self.verify_chain(&chain, now)?;
        let key = self.provider.key_provider.load_private_key(private_key)?;
        let candidate = CertifiedKey::new(chain, key);
        candidate.keys_match()?;
        self.active = Some(Arc::new(candidate));
        Ok(())
    }

    /// Return the active certificate if it is still valid at `now`.
    ///
    /// # Errors
    /// Refuses a previously installed certificate that is no longer valid.
    pub fn current(&self, now: UnixTime) -> Result<Option<Arc<CertifiedKey>>, Error> {
        let Some(active) = &self.active else {
            return Ok(None);
        };
        self.verify_chain(&active.cert, now)?;
        Ok(Some(active.clone()))
    }

    fn verify_chain(&self, chain: &[CertificateDer<'static>], now: UnixTime) -> Result<(), Error> {
        let (leaf, intermediates) = chain.split_first().ok_or(Error::NoCertificatesPresented)?;
        self.verifier
            .verify_server_cert(leaf, intermediates, &self.name, &[], now)?;
        Ok(())
    }
}
