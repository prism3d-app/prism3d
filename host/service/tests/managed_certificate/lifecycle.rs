use std::future::{Ready, pending, ready};
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use prism3d_host::managed_certificate::{
    ActivationError, EnrollmentError, IssuanceError, ManagedHttps, RestoreError,
};
use rcgen::{CertificateSigningRequestParams, SanType, date_time_ymd};
use rustls::client::VerifierBuilderError;
use rustls::pki_types::{
    CertificateDer, CertificateSigningRequestDer, DnsName, ServerName, UnixTime,
};
use rustls::sign::{CertifiedKey, SingleCertAndKey};
use rustls::time_provider::TimeProvider;
use rustls::{
    CertificateError, ClientConfig, Error, InconsistentKeys, RootCertStore, ServerConfig,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};

use super::{FIRST_EXPIRY, Issuer, NAME, april};

type Chain = Vec<CertificateDer<'static>>;

impl Issuer {
    fn sign(&self, request: &CertificateSigningRequestDer<'_>, expiry: u8) -> Chain {
        let mut csr = CertificateSigningRequestParams::from_der(request).unwrap();
        assert!(csr.params.distinguished_name.iter().next().is_none());
        assert_eq!(
            csr.params.subject_alt_names,
            [SanType::DnsName(NAME.try_into().unwrap())]
        );
        csr.params.not_before = date_time_ymd(2026, 4, 1);
        csr.params.not_after = date_time_ymd(2026, 4, expiry);
        let cert = csr.signed_by(&self.ca).unwrap();
        vec![cert.der().clone()]
    }

    fn open(&self, path: &Path, day: u8) -> ManagedHttps {
        ManagedHttps::open(path, self.roots.clone(), april(day)).unwrap()
    }

    async fn request_chain(&self, managed: &ManagedHttps, clock: &Clock, expiry: u8) -> Chain {
        managed
            .request(
                |csr| ready(Ok::<_, io::Error>(self.sign(&csr, expiry))),
                clock,
            )
            .await
            .unwrap()
    }
}

fn unexpected_issuer(_: CertificateSigningRequestDer<'_>) -> Ready<io::Result<Chain>> {
    panic!("must not contact the issuer")
}

#[derive(Debug)]
struct Clock(Option<UnixTime>);

impl Clock {
    fn at(now: UnixTime) -> Self {
        Self(Some(now))
    }
}

impl TimeProvider for Clock {
    fn current_time(&self) -> Option<UnixTime> {
        self.0
    }
}

async fn handshake(key: Arc<CertifiedKey>, roots: Arc<RootCertStore>, now: UnixTime) {
    #[expect(
        deprecated,
        reason = "test the same ring TLS provider used by the Host"
    )]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let clock = Arc::new(Clock::at(now));
    let server = ServerConfig::builder_with_details(provider.clone(), clock.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(SingleCertAndKey::from(key)));
    let client = ClientConfig::builder_with_details(provider, clock)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let (a, b) = tokio::io::duplex(8 * 1024);
    let name = ServerName::try_from(NAME).unwrap();
    let accept = TlsAcceptor::from(Arc::new(server)).accept(a);
    let connect = TlsConnector::from(Arc::new(client)).connect(name, b);
    let (server, client) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(accept, connect)
    })
    .await
    .expect("TLS peers complete the disposable handshake");
    server.unwrap();
    client.unwrap();
}

#[tokio::test]
async fn only_local_opt_in_allows_issuance_and_opt_out_survives_restart() {
    let trusted = Issuer::new();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("https");
    let name = DnsName::try_from(NAME).unwrap();
    let now = april(10);
    let clock = Clock::at(now);
    let mut untrusted = ManagedHttps::open(&path, Arc::new(RootCertStore::empty()), now).unwrap();
    assert!(matches!(
        untrusted.opt_in(name.clone()),
        Err(EnrollmentError::Trust(VerifierBuilderError::NoRootAnchors))
    ));
    assert!(matches!(
        untrusted.request(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
    drop(untrusted);

    let mut managed = trusted.open(&path, 10);
    managed.opt_out().unwrap();
    assert!(matches!(
        managed.activate(vec![], &clock),
        Err(ActivationError::NotEnabled)
    ));
    assert!(matches!(
        managed.request(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
    managed.opt_in(name).unwrap();
    drop(managed);

    let mut managed = trusted.open(&path, 10);
    let wrong_name = DnsName::try_from("other.workshop.example").unwrap();
    assert!(matches!(
        managed.opt_in(wrong_name),
        Err(EnrollmentError::AlreadyOptedIn)
    ));
    assert!(managed.current(now).unwrap().is_none());
    let chain = trusted.request_chain(&managed, &clock, FIRST_EXPIRY).await;
    managed.activate(chain, &clock).unwrap();
    handshake(
        managed.current(now).unwrap().unwrap(),
        trusted.roots.clone(),
        now,
    )
    .await;

    managed.opt_out().unwrap();
    assert!(managed.current(now).unwrap().is_none());
    drop(managed);
    let reopened = trusted.open(&path, 10);
    assert!(reopened.current(now).unwrap().is_none());
    assert!(matches!(
        reopened.request(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
}

#[tokio::test(start_paused = true)]
async fn offline_restart_and_renewal_keep_the_same_local_key() {
    let trusted = Issuer::new();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("https");
    let mut managed = trusted.open(&path, 10);
    managed.opt_in(DnsName::try_from(NAME).unwrap()).unwrap();
    let clock = Clock::at(april(10));
    let chain = trusted.request_chain(&managed, &clock, FIRST_EXPIRY).await;
    managed.activate(chain.clone(), &clock).unwrap();
    let original = managed.current(april(10)).unwrap().unwrap();
    drop(managed);

    let now = april(15);
    let managed = trusted.open(&path, 15);
    let restored = managed.current(now).unwrap().unwrap();
    assert_eq!(restored.cert, chain);
    handshake(restored, trusted.roots.clone(), now).await;

    let clock = Clock::at(now);
    let outage = managed
        .request(
            |_| ready(Err(io::Error::from(io::ErrorKind::ConnectionRefused))),
            &clock,
        )
        .await;
    assert!(matches!(
        outage,
        Err(IssuanceError::Issuer(cause)) if cause.kind() == io::ErrorKind::ConnectionRefused
    ));
    assert!(matches!(
        managed
            .request(|_| pending::<io::Result<Chain>>(), &clock)
            .await,
        Err(IssuanceError::TimedOut(_))
    ));
    assert_eq!(managed.current(now).unwrap().unwrap().cert, original.cert);
    assert!(managed.current(april(21)).is_err());
    drop(managed);

    // Even after expiry and restart a renewal uses the original enrollment, never a new key.
    let mut managed = trusted.open(&path, 21);
    assert!(managed.current(april(21)).unwrap().is_none());
    let clock = Clock::at(april(21));
    let chain = trusted.request_chain(&managed, &clock, 30).await;
    managed.activate(chain.clone(), &clock).unwrap();
    drop(managed);

    let now = april(22);
    let managed = trusted.open(&path, 22);
    let current = managed.current(now).unwrap().unwrap();
    assert_eq!(current.cert, chain);
    assert_ne!(current.cert, original.cert);
    assert_eq!(current.key.public_key(), original.key.public_key());
    handshake(current, trusted.roots, now).await;
}

#[tokio::test]
async fn rejected_renewal_never_replaces_the_persisted_certificate() {
    let trusted = Issuer::new();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("https");
    let mut managed = trusted.open(&path, 10);
    managed.opt_in(DnsName::try_from(NAME).unwrap()).unwrap();
    let clock = Clock::at(april(10));
    let chain = trusted.request_chain(&managed, &clock, FIRST_EXPIRY).await;
    managed.activate(chain.clone(), &clock).unwrap();
    let (wrong_key, _) = trusted.issue(NAME, 30);
    assert!(matches!(
        managed.activate(wrong_key, &clock),
        Err(ActivationError::Certificate(Error::InconsistentKeys(
            InconsistentKeys::KeyMismatch
        )))
    ));
    assert_eq!(managed.current(april(10)).unwrap().unwrap().cert, chain);
    drop(managed);

    let untrusted = Issuer::named("Untrusted restart CA");
    assert!(matches!(
        ManagedHttps::open(&path, untrusted.roots, april(10)),
        Err(RestoreError::Certificate(Error::InvalidCertificate(
            CertificateError::UnknownIssuer
        )))
    ));
    let reopened = trusted.open(&path, 10);
    assert_eq!(reopened.current(april(10)).unwrap().unwrap().cert, chain);
}

#[tokio::test]
async fn an_expired_certificate_cannot_restore_enrollment_for_a_different_name() {
    let trusted = Issuer::new();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("https");
    let mut managed = trusted.open(&path, 10);
    managed.opt_in(DnsName::try_from(NAME).unwrap()).unwrap();
    let clock = Clock::at(april(10));
    let chain = trusted.request_chain(&managed, &clock, FIRST_EXPIRY).await;
    managed.activate(chain, &clock).unwrap();
    drop(managed);

    let record = path.join("enrollment.json");
    let stored = tokio::fs::read_to_string(&record).await.unwrap();
    tokio::fs::write(&record, stored.replace(NAME, "other.workshop.example"))
        .await
        .unwrap();
    assert!(matches!(
        ManagedHttps::open(&path, trusted.roots, april(21)),
        Err(RestoreError::Certificate(Error::InvalidCertificate(
            CertificateError::NotValidForNameContext { .. }
        )))
    ));
}

#[tokio::test]
async fn issuance_needs_a_clock_both_before_the_request_and_after_the_response() {
    let trusted = Issuer::new();
    let root = tempfile::tempdir().unwrap();
    let mut managed = trusted.open(&root.path().join("https"), 10);
    managed.opt_in(DnsName::try_from(NAME).unwrap()).unwrap();
    let clock = Clock(None);
    assert!(matches!(
        managed.request(unexpected_issuer, &clock).await,
        Err(IssuanceError::ClockUnavailable)
    ));

    let clock = Clock::at(april(10));
    let chain = trusted.request_chain(&managed, &clock, FIRST_EXPIRY).await;
    assert!(matches!(
        managed.activate(chain.clone(), &Clock(None)),
        Err(ActivationError::ClockUnavailable)
    ));
    assert!(matches!(
        managed.activate(chain, &Clock::at(april(21))),
        Err(ActivationError::Certificate(Error::InvalidCertificate(
            CertificateError::ExpiredContext { .. }
        )))
    ));
    assert!(managed.current(april(10)).unwrap().is_none());
}
