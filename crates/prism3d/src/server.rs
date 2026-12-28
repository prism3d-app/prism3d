//! Only the private proxy socket admits the source address rewritten by
//! Caddy. The Workspace socket serves a separate, read-only Machines check.

use std::{future::IntoFuture, path::PathBuf, time::Duration};

use axum::Router;
use tokio::{net::TcpListener, sync::watch};

const SHUTDOWN_DRAIN: Duration = Duration::from_secs(1);

#[cfg(unix)]
pub struct Proxy {
    listener: tokio::net::UnixListener,
}

#[cfg(not(unix))]
pub struct Proxy;

impl Proxy {
    pub async fn bind(path: Option<PathBuf>) -> Result<Option<Self>, String> {
        let Some(path) = path else { return Ok(None) };
        #[cfg(unix)]
        {
            let listener = bind_private(&path)
                .await
                .map_err(|error| format!("Filament proxy: {error}"))?;
            Ok(Some(Self { listener }))
        }
        #[cfg(not(unix))]
        {
            Err(format!("{} requires Unix proxy sockets", path.display()))
        }
    }

    async fn serve(self, router: Router, signal: watch::Receiver<bool>) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            axum::serve(
                self.listener,
                router.layer(axum::Extension(filament_service::ProxyIngress)),
            )
            .with_graceful_shutdown(stopped(signal))
            .await
        }
        #[cfg(not(unix))]
        {
            let _ = (router, signal);
            Ok(())
        }
    }
}

#[cfg(unix)]
async fn bind_private(path: &std::path::Path) -> std::io::Result<tokio::net::UnixListener> {
    use std::{
        io::{Error, ErrorKind},
        os::unix::fs::{FileTypeExt, PermissionsExt},
    };

    // A restart can leave a socket on a still-mounted private volume.
    // Never replace another listener or a non-socket entry.
    match tokio::fs::symlink_metadata(path).await {
        Ok(stat) if stat.file_type().is_socket() => {
            match tokio::net::UnixStream::connect(path).await {
                Err(error) if error.kind() == ErrorKind::ConnectionRefused => {
                    tokio::fs::remove_file(path).await?;
                }
                Ok(_) => return Err(ErrorKind::AddrInUse.into()),
                Err(error) => return Err(error),
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (),
        Ok(_) => return Err(Error::other("socket path is not a socket")),
        Err(error) => return Err(error),
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    Ok(listener)
}

#[cfg(unix)]
async fn slice_targets(
    directory: PathBuf,
    router: Router,
    signal: watch::Receiver<bool>,
) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    // A missing private mount disables connected selection, not the Workshop.
    // Retry independently of the Projects worker and its storage.
    const RETRY: Duration = Duration::from_secs(5);
    let mut reported = false;
    loop {
        let private = tokio::fs::symlink_metadata(&directory)
            .await
            .is_ok_and(|m| m.is_dir() && m.permissions().mode() & 0o077 == 0);
        if private && let Ok(socket) = bind_private(&directory.join("targets.sock")).await {
            return axum::serve(socket, router)
                .with_graceful_shutdown(stopped(signal))
                .await;
        }
        if !reported {
            tracing::warn!("private Machines slice target socket unavailable; retrying");
            reported = true;
        }
        tokio::time::sleep(RETRY).await;
    }
}

pub async fn serve(
    listener: TcpListener,
    proxy: Option<Proxy>,
    router: Router,
    targets: Router,
) -> Result<(), String> {
    // Install the shutdown handler before announcing readiness. Docker sends SIGTERM.
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|error| format!("could not listen for SIGTERM: {error}"))?;
    let (stop, signal) = watch::channel(false);
    let shutdown = async move {
        #[cfg(unix)]
        terminate.recv().await;
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        stop.send_replace(true);
        // Long-lived streams have a bounded drain.
        tokio::time::sleep(SHUTDOWN_DRAIN).await;
    };
    tracing::info!(address = ?listener.local_addr(), "prism3d listening");
    let proxy_router = router.clone();
    let proxy_signal = signal.clone();
    let selection = async {
        #[cfg(unix)]
        if std::env::var("PRISM3D_SLICER").as_deref() == Ok("enabled")
            && let Some(directory) =
                std::env::var_os("PRISM3D_SLICE_TARGET_DIR").filter(|dir| !dir.is_empty())
        {
            return slice_targets(directory.into(), targets, signal.clone()).await;
        }
        #[cfg(not(unix))]
        drop(targets);
        std::future::pending::<std::io::Result<()>>().await
    };
    let server = axum::serve(listener, router).with_graceful_shutdown(stopped(signal.clone()));
    let proxy = async move {
        match proxy {
            Some(proxy) => proxy.serve(proxy_router, proxy_signal).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        result = server.into_future() => result.map_err(|error| format!("server failed: {error}")),
        result = proxy => result.map_err(|error| format!("Filament proxy server failed: {error}")),
        result = selection => result.map_err(|error| format!("private slice target server failed: {error}")),
        () = shutdown => Ok(()),
    }
}

async fn stopped(mut signal: watch::Receiver<bool>) {
    let _ = signal.wait_for(|stopped| *stopped).await;
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use axum::{extract::Extension, routing::get};
    use filament_service::ProxyIngress;

    use super::*;

    async fn ingress_kind(proxy: Option<Extension<ProxyIngress>>) -> &'static str {
        if proxy.is_some() { "proxy" } else { "direct" }
    }

    #[tokio::test]
    async fn only_the_private_socket_marks_proxy_requests() {
        // BSD sockaddr_un has a short path limit, including checkout prefixes.
        let folder = tempfile::tempdir_in(".").unwrap();
        let path = PathBuf::from(folder.path().file_name().unwrap()).join("workshop.sock");
        let proxy = Proxy::bind(Some(path.clone())).await.unwrap().unwrap();
        let address = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", address.local_addr().unwrap());
        let router = Router::new().route("/", get(ingress_kind));
        let (stop, signal) = watch::channel(false);
        let direct = tokio::spawn(
            axum::serve(address, router.clone())
                .with_graceful_shutdown(stopped(signal.clone()))
                .into_future(),
        );
        let proxied = tokio::spawn(proxy.serve(router, signal));
        let plain = reqwest::Client::builder().no_proxy().build().unwrap();
        let through = reqwest::Client::builder()
            .unix_socket(path.clone())
            .build()
            .unwrap();
        assert_eq!(
            plain.get(&url).send().await.unwrap().text().await.unwrap(),
            "direct"
        );
        assert_eq!(
            through
                .get(&url)
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "proxy"
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(
            Proxy::bind(Some(path.clone())).await.is_err(),
            "cannot replace a listening socket"
        );
        stop.send_replace(true);
        direct.await.unwrap().unwrap();
        proxied.await.unwrap().unwrap();
        assert!(
            Proxy::bind(Some(path)).await.unwrap().is_some(),
            "restart replaces a stale socket"
        );
    }

    #[tokio::test]
    async fn a_proxy_cannot_create_its_socket_under_a_missing_or_non_directory_parent() {
        let folder = tempfile::tempdir_in(".").unwrap();
        let parent = PathBuf::from(folder.path().file_name().unwrap()).join("parent");
        let socket = parent.join("workshop.sock");
        assert!(Proxy::bind(Some(socket.clone())).await.is_err());
        assert!(!parent.exists());
        tokio::fs::write(&parent, b"keep").await.unwrap();
        assert!(Proxy::bind(Some(socket)).await.is_err());
        assert_eq!(tokio::fs::read(parent).await.unwrap(), b"keep");
    }

    #[tokio::test]
    async fn a_non_socket_is_not_removed() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("workshop.sock");
        tokio::fs::write(&path, b"keep").await.unwrap();
        assert!(Proxy::bind(Some(path.clone())).await.is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"keep");
        assert!(Proxy::bind(None).await.unwrap().is_none());
    }
}
