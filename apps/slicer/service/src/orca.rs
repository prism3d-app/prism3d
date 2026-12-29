//! Pinned, offline OrcaSlicer adapter. Release code supplies reviewed presets;
//! this module does not register itself or select a substitute printer.

mod preset;
mod result;
mod stock;
mod three_mf;
#[cfg(test)]
mod u1_reference;

use std::{
    ffi::OsString,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

use prism3d_contracts::slicer_v2::{
    Availability, CuratedProfile, Encoding, Engine, Failure, Invocation, Plate, Progress, Report,
    Settings, Target, Unavailable,
};
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

use crate::{
    VerifiedInput,
    sandbox::{ProbeError, RunError, Sandbox, Tool},
};

use preset::Catalog;
pub use preset::Preset;

const VERSION: &str = "2.5.5";
const NOT_INSTALLED: Failure = Failure::Unavailable(Unavailable::NotInstalled);
/// A verified OrcaSlicer runtime and its immutable release-selected catalog.
pub struct Orca {
    sandbox: Sandbox,
    catalog: Catalog,
}

impl Orca {
    /// Admit exactly the reviewed Snapmaker U1 tuple from a pinned installation.
    ///
    /// Paths come from the release, not a request. The executable, libraries,
    /// loader and complete vendor profile tree must match the admitted build.
    /// This does not register an engine or install anything.
    ///
    /// # Errors
    /// Refuses a changed or writable installation and failed isolation probes.
    pub async fn probe_stock_u1(
        launcher: PathBuf,
        runtime: PathBuf,
        scratch: PathBuf,
        scratch_mib: u32,
    ) -> Result<Self, ProbeError> {
        let (loader, executable_digest) = native()?;
        let runtime = tokio::fs::canonicalize(runtime)
            .await
            .or(Err(NOT_INSTALLED))?;
        let executable = runtime.join("bin/orca-slicer");
        let installation = stock::verify(&runtime, Path::new(loader), executable_digest).await?;
        let catalog = Catalog::stock_u1(installation);
        let tool = Tool {
            executable,
            runtime,
            loader: loader.into(),
        };
        let sandbox = Sandbox::probe(launcher, tool, scratch, scratch_mib).await?;
        Ok(Self { sandbox, catalog })
    }

    /// Open the direct binary in a trusted, non-writable release runtime.
    ///
    /// The caller must supply the packaged loader, launcher and library
    /// closure, never a path from a job. No printer is inferred from Orca's
    /// bundled defaults or offered unless its exact preset is supplied.
    ///
    /// # Errors
    /// Refuses unproven architectures, a missing or changed binary, unsafe
    /// presets and a failed mandatory isolation probe.
    pub async fn probe(
        launcher: PathBuf,
        runtime: PathBuf,
        scratch: PathBuf,
        scratch_mib: u32,
        presets: Vec<Preset>,
    ) -> Result<Self, ProbeError> {
        let (loader, digest) = native()?;
        let runtime = tokio::fs::canonicalize(runtime)
            .await
            .or(Err(NOT_INSTALLED))?;
        let executable = runtime.join("bin/orca-slicer");
        verify_binary(&executable, digest).await?;
        let catalog = Catalog::new(presets)?;
        let tool = Tool {
            executable,
            runtime,
            loader: loader.into(),
        };
        let sandbox = Sandbox::probe(launcher, tool, scratch, scratch_mib).await?;
        Ok(Self { sandbox, catalog })
    }
}

impl Engine<VerifiedInput> for Orca {
    fn availability(&self, target: &Target, settings: &Settings) -> Availability {
        match self.catalog.select(target, settings) {
            Ok(_) => Availability::Available {
                version: self.catalog.version.clone(),
            },
            Err(reason) => Availability::Unavailable(reason),
        }
    }

    fn curated_profiles(&self) -> Vec<CuratedProfile> {
        self.catalog.curated_profiles()
    }

    fn slice<'a>(&'a self, plate: Plate<VerifiedInput>, report: Report<'a>) -> Invocation<'a> {
        Box::pin(async move {
            let preset = self
                .catalog
                .select(&plate.target, &plate.settings)
                .map_err(Failure::Unavailable)?;
            report(Progress::try_from(5)?);
            let encoding = plate.encoding;
            let name = match encoding {
                Encoding::Stl => "plate.stl",
                Encoding::ThreeMf => "plate.3mf",
            };
            let args = invocation_args(name, preset);
            let output = self
                .sandbox
                .run_prepared(plate.input, &args, async |input, scratch| {
                    let path = scratch.join(name);
                    match encoding {
                        Encoding::Stl => tokio::fs::symlink(input, path)
                            .await
                            .or(Err(Failure::DiskFull))?,
                        Encoding::ThreeMf => three_mf::stage(input, path).await?,
                    }
                    preset.stage(scratch).await
                })
                .await
                .map_err(failure)?;
            let output = result::read(output).await?;
            report(Progress::try_from(95)?);
            Ok(output)
        })
    }
}

fn invocation_args(input: &'static str, preset: &preset::Entry) -> Vec<OsString> {
    // Profile names, overrides, project metadata and uploaded filenames
    // never enter argv. Do not arrange or rotate the already prepared plate.
    let mut args = Vec::from(["--datadir", ".", "--outputdir", "."].map(OsString::from));
    args.extend(preset.arguments());
    args.extend(
        [
            "--arrange",
            "0",
            "--orient",
            "0",
            "--slice",
            "1",
            "--",
            input,
        ]
        .map(OsString::from),
    );
    args
}

fn native() -> Result<(&'static str, &'static str), Failure> {
    match std::env::consts::ARCH {
        "x86_64" => Ok((
            "/lib64/ld-linux-x86-64.so.2",
            "5f27be4dc9acec221933c8b96061164b14c60a9b440fcc8bbe9083db90bd82c4",
        )),
        "aarch64" => Ok((
            "/lib/ld-linux-aarch64.so.1",
            "f75199256a7be00bd3c318b6fac80d44294090ea818058b5378b1f46c183a74d",
        )),
        _ => Err(Failure::Unavailable(Unavailable::Architecture)),
    }
}

async fn verify_binary(path: &Path, expected: &str) -> Result<(), Failure> {
    let mut file = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)
        .await
        .or(Err(NOT_INSTALLED))?;
    let metadata = file.metadata().await.or(Err(NOT_INSTALLED))?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o222 != 0 {
        return Err(NOT_INSTALLED);
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).await.or(Err(NOT_INSTALLED))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    if hex(&digest.finalize()) == expected {
        Ok(())
    } else {
        Err(NOT_INSTALLED)
    }
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;

    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(encoded, "{byte:02x}").expect("formatting into a String cannot fail");
    }
    encoded
}

fn failure(error: RunError) -> Failure {
    match error {
        RunError::Sandbox(failure) => failure,
        // v2.5.5 CLI_DATA_FILE_ERROR = -6, as an unsigned Linux exit status.
        RunError::Exit(250) => Failure::InvalidInput,
        RunError::Exit(_) => Failure::Stopped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn binary_verification_refuses_missing_writable_linked_or_different_files() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("artifact");
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(verify_binary(&path, expected).await, Err(NOT_INSTALLED));
        tokio::fs::write(&path, b"abc").await.unwrap();
        assert_eq!(verify_binary(&path, expected).await, Err(NOT_INSTALLED));
        tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o555))
            .await
            .unwrap();
        assert_eq!(verify_binary(&path, expected).await, Ok(()));
        assert_eq!(verify_binary(&path, "").await, Err(NOT_INSTALLED));
        let alias = directory.path().join("link");
        tokio::fs::symlink(&path, &alias).await.unwrap();
        assert_eq!(verify_binary(&alias, expected).await, Err(NOT_INSTALLED));
    }

    #[test]
    fn only_known_exit_codes_are_normalized_and_limits_are_preserved() {
        assert_eq!(failure(RunError::Exit(250)), Failure::InvalidInput);
        assert_eq!(failure(RunError::Exit(17)), Failure::Stopped);
        assert_eq!(failure(RunError::Sandbox(Failure::Memory)), Failure::Memory);
    }
}
