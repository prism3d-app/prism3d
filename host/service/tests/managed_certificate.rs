//! Exercise managed certificate activation entirely in a disposable issuer's trust domain.

use std::future::{Ready, pending, ready};
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use prism3d_host::managed_certificate::{
    EnrollmentError, IssuanceError, ManagedHttps, WorkshopCertificate,
};
use rcgen::{
    BasicConstraints, CertificateParams, CertificateSigningRequestParams, CertifiedIssuer, DnType,
    IsCa, KeyPair, KeyUsagePurpose, SanType, date_time_ymd,
};
use rustls::client::VerifierBuilderError;
use rustls::pki_types::{
    CertificateDer, CertificateSigningRequestDer, DnsName, PrivateKeyDer, ServerName, UnixTime,
};
use rustls::sign::{CertifiedKey, SingleCertAndKey};
use rustls::time_provider::TimeProvider;
use rustls::{
    CertificateError, ClientConfig, Error, InconsistentKeys, RootCertStore, ServerConfig,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};

const NAME: &str = "installation.workshop.example";
const FIRST_EXPIRY: u8 = 20;

struct Issuer {
    ca: CertifiedIssuer<'static, KeyPair>,
    roots: Arc<RootCertStore>,
}

impl Issuer {
    fn new() -> Self {
        Self::named("Managed workshop fixture CA")
    }

    fn named(label: &str) -> Self {
        let mut params = CertificateParams::default();
        params.distinguished_name.push(DnType::CommonName, label);
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        let ca = CertifiedIssuer::self_signed(params, KeyPair::generate().unwrap()).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(ca.der().clone()).unwrap();
        Self {
            ca,
            roots: Arc::new(roots),
        }
    }

    fn slot(&self) -> WorkshopCertificate {
        WorkshopCertificate::new(DnsName::try_from(NAME).unwrap(), self.roots.clone()).unwrap()
    }

    fn sign(
        &self,
        request: &CertificateSigningRequestDer<'_>,
        expiry: u8,
    ) -> Vec<CertificateDer<'static>> {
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

    fn issue(
        &self,
        name: &str,
        expiry: u8,
    ) -> (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>) {
        let mut params = CertificateParams::new(vec![name.to_owned()]).unwrap();
        params.not_before = date_time_ymd(2026, 4, 1);
        params.not_after = date_time_ymd(2026, 4, expiry);
        let key = KeyPair::generate().unwrap();
        let cert = params.signed_by(&key, &self.ca).unwrap();
        (
            vec![cert.der().clone()],
            PrivateKeyDer::Pkcs8(key.serialize_der().into()),
        )
    }
}

fn april(day: u8) -> UnixTime {
    let seconds = u64::try_from(date_time_ymd(2026, 4, day).unix_timestamp()).unwrap();
    UnixTime::since_unix_epoch(Duration::from_secs(seconds))
}

fn unexpected_issuer(
    _: CertificateSigningRequestDer<'_>,
) -> Ready<io::Result<Vec<CertificateDer<'static>>>> {
    panic!("issuance must not contact the issuer")
}

#[test]
fn a_missing_trust_root_or_unissued_certificate_cannot_yield_tls_material() {
    assert!(matches!(
        WorkshopCertificate::new(
            DnsName::try_from(NAME).unwrap(),
            Arc::new(RootCertStore::empty())
        ),
        Err(VerifierBuilderError::NoRootAnchors)
    ));
    let mut slot = Issuer::new().slot();
    let key = PrivateKeyDer::Pkcs8(KeyPair::generate().unwrap().serialize_der().into());
    assert!(matches!(
        slot.activate(Vec::new(), key, april(10)),
        Err(Error::NoCertificatesPresented)
    ));
    assert!(slot.current(april(10)).unwrap().is_none());
}

#[test]
fn a_rejected_renewal_leaves_the_previous_certificate_active() {
    let trusted = Issuer::new();
    let mut slot = trusted.slot();
    let (first, key) = trusted.issue(NAME, FIRST_EXPIRY);
    slot.activate(first.clone(), key, april(10)).unwrap();

    let (wrong_name, key) = trusted.issue("another.workshop.example", 30);
    assert!(matches!(
        slot.activate(wrong_name, key, april(11)),
        Err(Error::InvalidCertificate(
            CertificateError::NotValidForNameContext { .. }
        ))
    ));
    let (wrong_issuer, key) = Issuer::named("Untrusted fixture CA").issue(NAME, 30);
    assert!(matches!(
        slot.activate(wrong_issuer, key, april(11)),
        Err(Error::InvalidCertificate(CertificateError::UnknownIssuer))
    ));
    let (chain, _) = trusted.issue(NAME, 30);
    let wrong_key = PrivateKeyDer::Pkcs8(KeyPair::generate().unwrap().serialize_der().into());
    assert!(matches!(
        slot.activate(chain, wrong_key, april(11)),
        Err(Error::InconsistentKeys(InconsistentKeys::KeyMismatch))
    ));
    let (chain, key) = trusted.issue(NAME, 4);
    assert!(matches!(
        slot.activate(chain, key, april(11)),
        Err(Error::InvalidCertificate(
            CertificateError::ExpiredContext { .. }
        ))
    ));
    assert_eq!(slot.current(april(11)).unwrap().unwrap().cert, first);
    assert!(matches!(
        slot.current(april(21)),
        Err(Error::InvalidCertificate(
            CertificateError::ExpiredContext { .. }
        ))
    ));
}

#[derive(Debug)]
struct Clock(Mutex<Option<UnixTime>>);

impl Clock {
    fn at(now: UnixTime) -> Self {
        Self(Mutex::new(Some(now)))
    }
}

impl TimeProvider for Clock {
    fn current_time(&self) -> Option<UnixTime> {
        *self.0.lock().unwrap()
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
async fn only_local_opt_in_allows_issuance_for_the_registered_name() {
    let trusted = Issuer::new();
    let mut managed = ManagedHttps::default();
    let name = DnsName::try_from(NAME).unwrap();
    let now = april(10);
    let clock = Clock::at(now);
    assert!(matches!(
        managed.issue(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
    assert!(matches!(
        managed.opt_in(name.clone(), Arc::new(RootCertStore::empty())),
        Err(EnrollmentError::Trust(VerifierBuilderError::NoRootAnchors))
    ));
    assert!(matches!(
        managed.issue(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
    managed.opt_in(name, trusted.roots.clone()).unwrap();
    let wrong_name = DnsName::try_from("other.workshop.example").unwrap();
    assert!(matches!(
        managed.opt_in(wrong_name, trusted.roots.clone()),
        Err(EnrollmentError::AlreadyOptedIn)
    ));
    assert!(managed.current(now).unwrap().is_none());
    managed
        .issue(
            |csr| ready(Ok::<_, io::Error>(trusted.sign(&csr, FIRST_EXPIRY))),
            &clock,
        )
        .await
        .unwrap();
    handshake(managed.current(now).unwrap().unwrap(), trusted.roots, now).await;

    managed.opt_out();
    assert!(managed.current(now).unwrap().is_none());
    assert!(matches!(
        managed.issue(unexpected_issuer, &clock).await,
        Err(IssuanceError::NotEnabled)
    ));
}

#[tokio::test(start_paused = true)]
async fn an_issuer_outage_keeps_the_certificate_and_allows_a_later_renewal() {
    let trusted = Issuer::new();
    let mut managed = ManagedHttps::default();
    managed
        .opt_in(DnsName::try_from(NAME).unwrap(), trusted.roots.clone())
        .unwrap();
    managed
        .issue(
            |csr| ready(Ok::<_, io::Error>(trusted.sign(&csr, FIRST_EXPIRY))),
            &Clock::at(april(10)),
        )
        .await
        .unwrap();
    let retry_time = april(15);
    let previous = managed.current(retry_time).unwrap().unwrap();
    let clock = Clock::at(retry_time);
    let outage = managed
        .issue(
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
            .issue(|_| pending::<io::Result<Vec<_>>>(), &clock)
            .await,
        Err(IssuanceError::TimedOut(_))
    ));
    assert_eq!(
        managed.current(retry_time).unwrap().unwrap().cert,
        previous.cert
    );
    assert!(matches!(
        managed.current(april(21)),
        Err(Error::InvalidCertificate(
            CertificateError::ExpiredContext { .. }
        ))
    ));

    managed
        .issue(
            |csr| ready(Ok::<_, io::Error>(trusted.sign(&csr, 30))),
            &clock,
        )
        .await
        .unwrap();
    let now = april(21);
    let current = managed.current(now).unwrap().unwrap();
    assert_ne!(current.cert, previous.cert);
    handshake(current, trusted.roots, now).await;
}

#[tokio::test]
async fn issuance_needs_a_clock_both_before_the_request_and_after_the_response() {
    let trusted = Issuer::new();
    let mut managed = ManagedHttps::default();
    managed
        .opt_in(DnsName::try_from(NAME).unwrap(), trusted.roots.clone())
        .unwrap();
    let clock = Clock(Mutex::new(None));
    assert!(matches!(
        managed.issue(unexpected_issuer, &clock).await,
        Err(IssuanceError::ClockUnavailable)
    ));

    let clock = Clock::at(april(10));
    let expired = managed
        .issue(
            |csr| {
                let clock = &clock;
                let trusted = &trusted;
                async move {
                    let chain = trusted.sign(&csr, FIRST_EXPIRY);
                    *clock.0.lock().unwrap() = Some(april(21));
                    Ok::<_, io::Error>(chain)
                }
            },
            &clock,
        )
        .await;
    assert!(matches!(
        expired,
        Err(IssuanceError::Certificate(Error::InvalidCertificate(
            CertificateError::ExpiredContext { .. }
        )))
    ));
    assert!(managed.current(april(10)).unwrap().is_none());
}
