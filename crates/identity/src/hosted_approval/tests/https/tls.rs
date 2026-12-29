//! Disposable loopback only. No public trust roots or DNS lookups.

use std::net::{Ipv4Addr, SocketAddr};

use axum::{Router, serve::Listener};
use rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_rustls::{TlsAcceptor, server::TlsStream};

use super::ApprovalHttp;

pub(in crate::hosted_approval) struct Loopback {
    tcp: TcpListener,
    pub address: SocketAddr,
}

impl Loopback {
    pub(in crate::hosted_approval) async fn bind() -> Self {
        Self::bind_port(0).await
    }

    pub(in crate::hosted_approval) async fn bind_port(port: u16) -> Self {
        let tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        let address = tcp.local_addr().unwrap();
        Self { tcp, address }
    }

    pub(in crate::hosted_approval) fn serve(self, router: Router) -> Server {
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
        let (shutdown, stop) = oneshot::channel();
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = stop.await;
                })
                .await
                .unwrap();
        });
        Server {
            address: self.address,
            root,
            task,
            shutdown: Some(shutdown),
        }
    }
}

pub(in crate::hosted_approval) struct Server {
    address: SocketAddr,
    root: reqwest::Certificate,
    task: JoinHandle<()>,
    shutdown: Option<oneshot::Sender<()>>,
}

impl Server {
    pub(in crate::hosted_approval) fn address(&self) -> SocketAddr {
        self.address
    }

    pub(in crate::hosted_approval) fn client(&self) -> ApprovalHttp {
        let client = ApprovalHttp::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(self.root.clone())
            .resolve("identity.invalid", self.address)
            .resolve("different.invalid", self.address)
            .build()
            .unwrap();
        ApprovalHttp(client)
    }

    pub(in crate::hosted_approval) async fn stop(mut self) {
        self.shutdown.take().unwrap().send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), &mut self.task)
            .await
            .unwrap()
            .unwrap();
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
