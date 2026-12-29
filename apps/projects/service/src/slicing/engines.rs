//! Discover only trusted engines at release-owned installation paths.

use slicer_service::Engines;

#[cfg(target_os = "linux")]
use std::{ffi::OsStr, path::Path, sync::Arc};

#[cfg(target_os = "linux")]
use slicer_service::{model::Server, orca::Orca};

#[cfg(target_os = "linux")]
const ORCA_RUNTIME: &str = "/opt/prism3d/orca";
#[cfg(target_os = "linux")]
const DEFAULT_SCRATCH_MIB: u32 = 1024;

#[cfg(target_os = "linux")]
#[derive(Debug, Eq, PartialEq, thiserror::Error)]
enum OrcaConfiguration {
    #[error("use enabled or disabled for PRISM3D_SLICER_ORCA")]
    Engine,
    #[error("SLICER_SCRATCH_MIB must be an integer")]
    Scratch,
}

#[cfg(target_os = "linux")]
pub(super) async fn installed() -> Engines {
    let setting = std::env::var_os("PRISM3D_SLICER_ORCA");
    let scratch = std::env::var_os("SLICER_SCRATCH_MIB");
    load_orca(
        Path::new(ORCA_RUNTIME),
        setting.as_deref(),
        scratch.as_deref(),
    )
    .await
}

#[cfg(not(target_os = "linux"))]
pub(super) async fn installed() -> Engines {
    Engines::new()
}

#[cfg(target_os = "linux")]
fn orca_scratch(
    setting: Option<&OsStr>,
    scratch: Option<&OsStr>,
) -> Result<Option<u32>, OrcaConfiguration> {
    match setting {
        Some(value) if value == "disabled" => return Ok(None),
        Some(value) if value != "enabled" => return Err(OrcaConfiguration::Engine),
        _ => {}
    }
    let Some(scratch) = scratch else {
        return Ok(Some(DEFAULT_SCRATCH_MIB));
    };
    scratch
        .to_str()
        .and_then(|value| value.parse().ok())
        .map(Some)
        .ok_or(OrcaConfiguration::Scratch)
}

#[cfg(target_os = "linux")]
pub(super) async fn load_orca(
    runtime: &Path,
    setting: Option<&OsStr>,
    scratch: Option<&OsStr>,
) -> Engines {
    let mut engines = Engines::new();
    let scratch_mib = match orca_scratch(setting, scratch) {
        Ok(Some(size)) => size,
        Ok(None) => return engines,
        Err(error) => {
            tracing::warn!(%error, "OrcaSlicer is unavailable");
            return engines;
        }
    };
    match tokio::fs::try_exists(runtime).await {
        Ok(true) => {}
        Ok(false) => return engines,
        Err(error) => {
            tracing::warn!(%error, "could not check the OrcaSlicer installation");
            return engines;
        }
    }
    match Orca::probe_stock_u1(
        "/usr/local/bin/slicer-launch".into(),
        runtime.to_owned(),
        "/run/slicer".into(),
        scratch_mib,
    )
    .await
    {
        Ok(engine) => {
            engines.insert(Server::OrcaSlicer, Arc::new(engine));
        }
        Err(error) => tracing::warn!(%error, "OrcaSlicer is unavailable"),
    }
    engines
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn orca_defaults_on_and_opt_out_does_not_need_valid_scratch() {
        assert_eq!(orca_scratch(None, None), Ok(Some(1024)));
        assert_eq!(
            orca_scratch(Some("enabled".as_ref()), Some("256".as_ref())),
            Ok(Some(256))
        );
        assert_eq!(
            orca_scratch(Some("disabled".as_ref()), Some("bad".as_ref())),
            Ok(None)
        );
        assert_eq!(
            orca_scratch(Some("true".as_ref()), None),
            Err(OrcaConfiguration::Engine)
        );
        assert_eq!(
            orca_scratch(None, Some("1g".as_ref())),
            Err(OrcaConfiguration::Scratch)
        );
    }

    #[tokio::test]
    async fn missing_or_incomplete_packages_never_register_an_engine() {
        let root = tempfile::tempdir().unwrap();
        let runtime = root.path().join("orca");
        assert!(load_orca(&runtime, None, None).await.is_empty());
        tokio::fs::create_dir(&runtime).await.unwrap();
        assert!(load_orca(&runtime, None, None).await.is_empty());
        assert!(
            load_orca(&runtime, Some("disabled".as_ref()), None)
                .await
                .is_empty()
        );
        assert!(
            load_orca(&runtime, Some("typo".as_ref()), None)
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn an_uninspectable_installation_does_not_register_an_engine() {
        let root = tempfile::tempdir().unwrap();
        let cycle = root.path().join("cycle");
        tokio::fs::symlink(&cycle, &cycle).await.unwrap();
        assert!(load_orca(&cycle, None, None).await.is_empty());
    }
}
