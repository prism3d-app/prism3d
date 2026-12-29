//! Exercise managed certificate activation entirely in a disposable issuer's trust domain.

use std::sync::Arc;
use std::time::Duration;

use prism3d_host::managed_certificate::WorkshopCertificate;
use rcgen::{
    BasicConstraints, CertificateParams, CertifiedIssuer, DnType, IsCa, KeyPair, KeyUsagePurpose,
    date_time_ymd,
};
use rustls::client::VerifierBuilderError;
use rustls::pki_types::{CertificateDer, DnsName, PrivateKeyDer, ServerName, UnixTime};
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
struct Clock(UnixTime);

impl TimeProvider for Clock {
    fn current_time(&self) -> Option<UnixTime> {
        Some(self.0)
    }
}

async fn handshake(key: Arc<CertifiedKey>, roots: Arc<RootCertStore>, now: UnixTime) {
    #[expect(
        deprecated,
        reason = "test the same ring TLS provider used by the Host"
    )]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let clock = Arc::new(Clock(now));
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
async fn a_valid_renewal_serves_the_registered_name_after_the_old_certificate_expires() {
    let trusted = Issuer::new();
    let mut slot = trusted.slot();
    let (first, key) = trusted.issue(NAME, FIRST_EXPIRY);
    slot.activate(first, key, april(10)).unwrap();
    let (renewed, key) = trusted.issue(NAME, 30);
    slot.activate(renewed.clone(), key, april(15)).unwrap();
    let now = april(21);
    let current = slot.current(now).unwrap().unwrap();
    assert_eq!(current.cert, renewed);
    handshake(current, trusted.roots, now).await;
}
