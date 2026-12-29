//! Single-process approval broker for private, disposable testing behind trusted HTTPS.

use std::{
    env, io,
    path::Path,
    process::ExitCode,
    time::{SystemTime, UNIX_EPOCH},
};

use prism3d_identity::hosted_approval::{
    ServerTime,
    deployment::{PrivateBrokerConfig, PrivateBrokerError},
};
use thiserror::Error;

fn main() -> ExitCode {
    tracing_subscriber::fmt::init();
    match read_config().and_then(serve) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "private approval broker stopped");
            ExitCode::FAILURE
        }
    }
}

fn read_config() -> Result<PrivateBrokerConfig, RunError> {
    let path = env::var("PRISM3D_APPROVAL_BROKER_FILE").map_err(RunError::ConfigPath)?;
    Ok(PrivateBrokerConfig::read(Path::new(&path))?)
}

#[tokio::main(flavor = "current_thread")]
async fn serve(config: PrivateBrokerConfig) -> Result<(), RunError> {
    let bind = config.bind();
    let http = config.into_http(server_time).await?;
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .map_err(RunError::Bind)?;
    let address = listener.local_addr().map_err(RunError::Bind)?;
    tracing::info!(%address, "private approval broker listening behind operator HTTPS");
    axum::serve(listener, http.router())
        .await
        .map_err(RunError::Serve)
}

fn server_time() -> ServerTime {
    let age = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    ServerTime::from_unix_seconds(age.as_secs())
}

#[derive(Debug, Error)]
enum RunError {
    #[error("PRISM3D_APPROVAL_BROKER_FILE must name a broker configuration file")]
    ConfigPath(#[source] env::VarError),
    #[error("PRISM3D_APPROVAL_BROKER_FILE: {0}")]
    Config(#[from] PrivateBrokerError),
    #[error("could not bind the loopback listener: {0}")]
    Bind(#[source] io::Error),
    #[error("could not serve the broker router: {0}")]
    Serve(#[source] io::Error),
}
