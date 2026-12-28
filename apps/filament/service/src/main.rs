use std::io::Write;
use std::process::ExitCode;

use filament_service::PermissionsError;

/// Writes a command's answer for the person or script that ran it.
fn answer(output: &str) -> Result<(), String> {
    writeln!(std::io::stdout().lock(), "{output}")
        .map_err(|error| format!("Cannot write the answer: {error}"))
}

#[tokio::main]
async fn main() -> ExitCode {
    use tracing_subscriber::prelude::*;
    tracing_subscriber::registry()
        // WebSocket trace frames include the Supervisor credential and Core's user list.
        .with(tracing_subscriber::filter::filter_fn(|metadata| {
            !metadata.target().starts_with("tungstenite")
                && !metadata.target().starts_with("tokio_tungstenite")
        }))
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();
    // `filament-service check-catalog <folder>`: the image build checks the catalog it bundles.
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [] => finish(
            filament_service::run_from_env()
                .await
                .map_err(|error| error.to_string()),
        ),
        [command, folder] if command == "check-catalog" => finish(
            filament_service::check_catalog(std::path::Path::new(folder))
                .map(|summary| tracing::info!("{summary}"))
                .map_err(|error| error.to_string()),
        ),
        [command] if command == "workshop-address" => {
            finish(workshop_address().and_then(|output| answer(&output)))
        }
        _ => permissions(&args).await,
    }
}

fn workshop_address() -> Result<String, String> {
    if std::env::var("FILAMENT_MODE").as_deref() != Ok("standalone") {
        return Err("workshop-address is only for standalone Filament, not Supervisor ingress or bundled Filament".into());
    }
    prism3d_host::console_workshop_address().map_err(|error| error.to_string())
}

async fn permissions(args: &[String]) -> ExitCode {
    let result = match filament_service::permissions_from_env(args).await {
        Ok(output) => answer(&output),
        Err(error @ PermissionsError::NotStandaloneDatabase) => {
            tracing::error!(code = %"not_standalone_database", "{error}");
            return ExitCode::from(1);
        }
        Err(error) => Err(error.to_string()),
    };
    finish(result)
}

fn finish(result: Result<(), String>) -> ExitCode {
    if let Err(message) = result {
        tracing::error!("{message}");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
