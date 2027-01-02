use std::net::Ipv4Addr;
use std::sync::Arc;

use futures::{SinkExt, StreamExt};
use rustls::{AlertDescription, ServerConfig, pki_types::PrivatePkcs8KeyDer};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::{accept_async, tungstenite::Message};

use super::{DEADLINE, Error, connect_manual};

#[tokio::test]
async fn https_home_assistant_rejects_an_untrusted_certificate_with_both_providers_linked() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let key = rcgen::generate_simple_self_signed(vec![address.ip().to_string()]).unwrap();
    let private = PrivatePkcs8KeyDer::from(key.signing_key.serialize_der());
    let config =
        ServerConfig::builder_with_provider(rustls::crypto::aws_lc_rs::default_provider().into())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![key.cert.der().clone()], private.into())
            .unwrap();

    let url = format!("https://{address}");
    let (client, server) = timeout(DEADLINE, async {
        tokio::join!(connect_manual(&url, "fixture-token"), async {
            let (stream, _) = listener.accept().await.unwrap();
            TlsAcceptor::from(Arc::new(config)).accept(stream).await
        })
    })
    .await
    .expect("the TLS handshake finishes");

    assert!(matches!(client, Err(Error::Unreachable)));
    let error = server.expect_err("the client rejects the certificate before WebSocket auth");
    assert!(matches!(
        error
            .get_ref()
            .and_then(|source| source.downcast_ref::<rustls::Error>()),
        Some(rustls::Error::AlertReceived(AlertDescription::UnknownCA))
    ));
}

#[tokio::test]
async fn a_websocket_with_a_malformed_greeting_does_not_receive_the_token() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (client, next) = timeout(DEADLINE, async {
        tokio::join!(connect_manual(&url, "fixture-token"), async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            socket.send(Message::Text("not JSON".into())).await.unwrap();
            socket.next().await
        })
    })
    .await
    .expect("the client disconnects after the malformed greeting");

    assert!(matches!(client, Err(Error::UnexpectedReply)));
    assert!(matches!(next, None | Some(Err(_) | Ok(Message::Close(_)))));
}
