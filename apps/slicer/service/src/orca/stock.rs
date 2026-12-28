//! Exact vendor admission; never grants template execution to a `Preset`.

mod inventory;

use std::{
    collections::BTreeMap,
    ffi::OsString,
    num::NonZeroU32,
    path::{Path, PathBuf},
};

use prism3d_contracts::slicer_v2::{Failure, Maker, Profiles, Target, Unavailable};
use sha2::{Digest, Sha256};

use super::{NOT_INSTALLED, hex};

pub(super) const SOURCE_PINS: &str = include_str!("stock/u1.sha256");
pub(super) const BED: &str = "Textured PEI Plate";
pub(super) const MODEL: &str = "Snapmaker U1";
const PRINTER: &str = "Snapmaker U1 (0.4 nozzle)";
const PROCESS: &str = "0.20 Standard @Snapmaker U1 (0.4 nozzle)";
const FILAMENT: &str = "Generic PLA @U1 0.4 nozzle";
const SUBTREE: &str = "resources/profiles";
const MACHINE_FILE: &str = "Snapmaker/machine/Snapmaker U1 (0.4 nozzle).json";
const PROCESS_FILE: &str = "Snapmaker/process/0.20 Standard @Snapmaker U1 (0.4 nozzle).json";
const FILAMENT_FILE: &str = "Snapmaker/filament/Generic PLA @U1 0.4 nozzle.json";
const UNSUPPORTED: Failure = Failure::Unavailable(Unavailable::UnsupportedSettings);

// SHA-256 of the path-sorted package inventory (private loader closure and
// ELF). The system loader retains its absolute path; the files in the
// runtime use paths relative to the installation root.
#[cfg(target_arch = "aarch64")]
const CLOSURE: &str = "51fa73d20d3ac7795908e73f2746209e91341e9d58c37a86cf952b2bd9d35337";
#[cfg(target_arch = "x86_64")]
const CLOSURE: &str = "6ef5c19466cf01bff21870d5f07a3b9ef98ec3303e94b95c2ac6e00cd41f9cbf";
#[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
const CLOSURE: &str = "";

pub(super) struct Installation {
    profiles: PathBuf,
    identity: String,
}

impl Installation {
    pub(super) fn identity(&self) -> &str {
        &self.identity
    }

    pub(super) fn arguments(&self) -> Vec<OsString> {
        let mut args = profile_arguments(&self.profiles);
        args.extend(["--curr-bed-type", BED].map(OsString::from));
        args
    }
}

pub(super) fn target() -> Target {
    Target {
        maker: Maker::Other,
        model: MODEL.into(),
        nozzle_microns: NonZeroU32::new(400).expect("the U1 nozzle is nonzero"),
    }
}

pub(super) fn profiles() -> Profiles {
    Profiles {
        printer: PRINTER.into(),
        process: PROCESS.into(),
        filaments: vec![FILAMENT.into()],
        overrides: BTreeMap::new(),
    }
}

pub(super) fn profile_arguments(profiles: &Path) -> Vec<OsString> {
    let mut machine_and_process = profiles.join(MACHINE_FILE).into_os_string();
    machine_and_process.push(";");
    machine_and_process.push(profiles.join(PROCESS_FILE));
    vec![
        "--load-settings".into(),
        machine_and_process,
        "--load-filaments".into(),
        profiles.join(FILAMENT_FILE).into_os_string(),
    ]
}

pub(super) async fn verify(
    runtime: &Path,
    loader: &Path,
    executable_digest: &str,
) -> Result<Installation, Failure> {
    if runtime.as_os_str().as_encoded_bytes().contains(&b';') {
        return Err(NOT_INSTALLED);
    }
    inventory::check(runtime, loader, executable_digest, CLOSURE).await?;
    let mut version = Sha256::new();
    version.update(CLOSURE);
    version.update(SOURCE_PINS);
    version.update(BED);
    Ok(Installation {
        profiles: runtime.join(SUBTREE),
        identity: hex(&version.finalize()),
    })
}

#[cfg(test)]
mod tests {
    use prism3d_contracts::slicer_v2::Settings;

    use super::*;
    use crate::orca::preset::Catalog;

    #[test]
    fn stock_admission_has_one_target_one_filament_and_no_overrides() {
        let target = target();
        let fixture = profiles();
        let catalog = Catalog::stock_u1(Installation {
            profiles: PathBuf::from("/opt/orca-proof/resources/profiles"),
            identity: "fixture-verified".into(),
        });
        assert_eq!(catalog.version, "2.5.5+fixture-verified");
        let settings = Settings::OrcaSlicer(fixture.clone());
        let entry = catalog.select(&target, &settings).ok().unwrap();
        assert!(
            entry
                .arguments()
                .ends_with(&["--curr-bed-type".into(), BED.into()])
        );
        for wrong in [
            Target {
                maker: Maker::Prusa,
                ..target.clone()
            },
            Target {
                model: "Snapmaker J1".into(),
                ..target.clone()
            },
            Target {
                nozzle_microns: NonZeroU32::new(600).unwrap(),
                ..target.clone()
            },
        ] {
            assert_eq!(
                catalog.select(&wrong, &settings).err(),
                Some(Unavailable::UnsupportedPrinter)
            );
        }
        for wrong in [
            Settings::PrusaSlicer(fixture.clone()),
            Settings::OrcaSlicer(Profiles {
                process: "Other".into(),
                ..fixture.clone()
            }),
            Settings::OrcaSlicer(Profiles {
                filaments: vec![FILAMENT.into(), FILAMENT.into()],
                ..fixture.clone()
            }),
            Settings::OrcaSlicer(Profiles {
                overrides: BTreeMap::from([("curr_bed_type".into(), "Cool Plate".into())]),
                ..fixture
            }),
        ] {
            assert_eq!(
                catalog.select(&target, &wrong).err(),
                Some(Unavailable::UnsupportedSettings)
            );
        }
    }

    #[tokio::test]
    async fn admission_refuses_an_ambiguous_cli_path_or_mutable_installation() {
        let dir = tempfile::tempdir().unwrap();
        let loader = std::env::current_exe().unwrap();
        for path in [
            dir.path().to_owned(),
            dir.path().join("unexpected;delimiter"),
        ] {
            assert_eq!(
                verify(&path, &loader, "unused").await.err(),
                Some(NOT_INSTALLED)
            );
        }
    }
}
