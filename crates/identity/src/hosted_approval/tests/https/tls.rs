//! Disposable loopback only. No public trust roots or DNS lookups.

use std::net::{Ipv4Addr, SocketAddr};

use axum::{Router, serve::Listener};
use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_rustls::{TlsAcceptor, server::TlsStream};

use super::ApprovalHttp;

pub(super) struct Loopback {
    tcp: TcpListener,
    pub address: SocketAddr,
}

impl Loopback {
    pub(super) async fn bind() -> Self {
        let tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = tcp.local_addr().unwrap();
        Self { tcp, address }
    }

    pub(super) fn serve(self, router: Router) -> Server {
        let key = rcgen::generate_simple_self_signed(vec![
            "identity.invalid".to_owned(),
            self.address.ip().to_string(),
        ])
        .unwrap();
        let cert = key.cert.der().clone();
        let root = reqwest::Certificate::from_der(&cert).unwrap();
        let private = PrivatePkcs8KeyDer::from(key.signing_key.serialize_der());
        #[expect(
            deprecated,
            reason = "ring lacks post-quantum exchange; loopback fixture only"
        )]
        let provider = rustls::crypto::ring::default_provider();
        let config = ServerConfig::builder_with_provider(provider.into())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], private.into())
            .unwrap();
        let listener = TlsListener {
            tcp: self.tcp,
            tls: TlsAcceptor::from(std::sync::Arc::new(config)),
        };
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Server {
            address: self.address,
            root,
            task,
        }
    }
}

pub(super) struct Server {
    address: SocketAddr,
    root: reqwest::Certificate,
    task: JoinHandle<()>,
}

impl Server {
    pub(super) fn address(&self) -> SocketAddr {
        self.address
    }

    pub(super) fn client(&self) -> ApprovalHttp {
        let client = ApprovalHttp::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(self.root.clone())
            .resolve("identity.invalid", self.address)
            .resolve("different.invalid", self.address)
            .build()
            .unwrap();
        ApprovalHttp(client)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct TlsListener {
    tcp: TcpListener,
    tls: TlsAcceptor,
}

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (stream, peer) = Listener::accept(&mut self.tcp).await;
            if let Ok(stream) = self.tls.accept(stream).await {
                return (stream, peer);
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.tcp.local_addr()
    }
}
