use std::{
    collections::BTreeMap,
    fs::Metadata,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use nix::sys::statvfs::{FsFlags, statvfs};
use prism3d_contracts::slicer_v2::Failure;
use sha2::{Digest, Sha256};
use tokio::{fs, io::AsyncReadExt};

use super::{SOURCE_PINS, SUBTREE, UNSUPPORTED};
use crate::orca::{NOT_INSTALLED, hex};

// The largest pinned file is the direct ELF. Bound each read even if a
// different installation occupies a trusted path.
const NATIVE_BYTES: u64 = 256 * 1024 * 1024;
const PROFILE_BYTES: u64 = 128 * 1024;
const ELF: &str = "bin/orca-slicer";

pub(super) async fn check(
    runtime: &Path,
    loader: &Path,
    executable_digest: &str,
    expected: &str,
) -> Result<(), Failure> {
    let loader_path = fs::canonicalize(loader).await.or(Err(NOT_INSTALLED))?;
    for path in [runtime, loader_path.as_path()] {
        if !statvfs(path)
            .or(Err(NOT_INSTALLED))?
            .flags()
            .contains(FsFlags::ST_RDONLY)
        {
            return Err(NOT_INSTALLED);
        }
        for ancestor in path.ancestors() {
            protected(
                &fs::symlink_metadata(ancestor)
                    .await
                    .or(Err(NOT_INSTALLED))?,
                0,
            )?;
        }
    }
    let mut native = scan(runtime, 0, profile_pins()).await?;
    native.insert(
        loader.to_owned(),
        digest(&loader_path, NATIVE_BYTES, NOT_INSTALLED).await?,
    );
    if native.get(Path::new(ELF)).map(String::as_str) != Some(executable_digest)
        || closure_digest(native) != expected
    {
        return Err(NOT_INSTALLED);
    }
    Ok(())
}

fn protected(metadata: &Metadata, owner: u32) -> Result<(), Failure> {
    if metadata.uid() != owner || metadata.mode() & 0o022 != 0 {
        return Err(NOT_INSTALLED);
    }
    Ok(())
}

fn profile_pins() -> BTreeMap<PathBuf, &'static str> {
    SOURCE_PINS
        .lines()
        .filter_map(|line| line.split_once("  "))
        .map(|(digest, name)| (Path::new(SUBTREE).join(name), digest))
        .collect()
}

async fn scan(
    root: &Path,
    owner: u32,
    mut profiles: BTreeMap<PathBuf, &str>,
) -> Result<BTreeMap<PathBuf, String>, Failure> {
    let mut native = BTreeMap::new();
    let mut dirs = vec![PathBuf::new()];
    while let Some(dir) = dirs.pop() {
        let mut entries = fs::read_dir(root.join(&dir)).await.or(Err(NOT_INSTALLED))?;
        while let Some(entry) = entries.next_entry().await.or(Err(NOT_INSTALLED))? {
            let relative = dir.join(entry.file_name());
            let metadata = entry.metadata().await.or(Err(NOT_INSTALLED))?;
            protected(&metadata, owner)?;
            if metadata.is_dir() {
                check_directory(&relative, &profiles)?;
                dirs.push(relative);
                continue;
            }
            record_file(
                &mut profiles,
                &mut native,
                relative,
                &entry.path(),
                &metadata,
            )
            .await?;
        }
    }
    if !profiles.is_empty() {
        return Err(UNSUPPORTED);
    }
    Ok(native)
}

fn check_directory(path: &Path, profiles: &BTreeMap<PathBuf, &str>) -> Result<(), Failure> {
    if path == Path::new("bin") || profiles.keys().any(|profile| profile.starts_with(path)) {
        Ok(())
    } else {
        Err(UNSUPPORTED)
    }
}

async fn record_file(
    profiles: &mut BTreeMap<PathBuf, &str>,
    native: &mut BTreeMap<PathBuf, String>,
    relative: PathBuf,
    file: &Path,
    metadata: &Metadata,
) -> Result<(), Failure> {
    if !metadata.is_file() {
        return Err(NOT_INSTALLED);
    }
    if relative.starts_with("resources") {
        let expected = profiles.remove(&relative).ok_or(UNSUPPORTED)?;
        if digest(file, PROFILE_BYTES, UNSUPPORTED).await? != expected {
            return Err(UNSUPPORTED);
        }
    } else {
        native.insert(relative, digest(file, NATIVE_BYTES, NOT_INSTALLED).await?);
    }
    Ok(())
}

async fn digest(path: &Path, limit: u64, failure: Failure) -> Result<String, Failure> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)
        .await
        .or(Err(failure))?;
    let metadata = file.metadata().await.or(Err(failure))?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(failure);
    }
    let mut file = file.take(limit + 1);
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).await.or(Err(failure))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    if file.limit() == 0 {
        return Err(failure);
    }
    Ok(hex(&digest.finalize()))
}

fn closure_digest(native: BTreeMap<PathBuf, String>) -> String {
    let mut hash = Sha256::new();
    for (path, digest) in native {
        hash.update(digest);
        hash.update(b"  ");
        hash.update(path.as_os_str().as_encoded_bytes());
        hash.update(b"\n");
    }
    hex(&hash.finalize())
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[tokio::test]
    async fn verification_rejects_unreviewed_missing_changed_or_mutable_inputs() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let owner = fs::metadata(root).await.unwrap().uid();
        let preset = Path::new(SUBTREE).join("preset.json");
        let file = root.join(&preset);
        fs::create_dir_all(file.parent().unwrap()).await.unwrap();
        fs::create_dir(root.join("bin")).await.unwrap();
        fs::write(root.join(ELF), "abc").await.unwrap();
        let pins = BTreeMap::from([(preset, ABC)]);
        assert_eq!(scan(root, owner, pins.clone()).await, Err(UNSUPPORTED));
        fs::write(&file, "drift").await.unwrap();
        assert_eq!(scan(root, owner, pins.clone()).await, Err(UNSUPPORTED));
        fs::write(&file, "abc").await.unwrap();
        assert_eq!(
            scan(root, owner, pins.clone()).await.unwrap(),
            BTreeMap::from([(ELF.into(), ABC.into())])
        );
        let extra = file.with_extension("opc");
        fs::write(&extra, "abc").await.unwrap();
        assert_eq!(scan(root, owner, pins.clone()).await, Err(UNSUPPORTED));
        fs::remove_file(&extra).await.unwrap();
        fs::create_dir(&extra).await.unwrap();
        assert_eq!(scan(root, owner, pins.clone()).await, Err(UNSUPPORTED));
        fs::remove_dir(&extra).await.unwrap();
        fs::symlink(&file, &extra).await.unwrap();
        assert_eq!(scan(root, owner, pins.clone()).await, Err(NOT_INSTALLED));
        fs::remove_file(&extra).await.unwrap();
        fs::set_permissions(&file, std::fs::Permissions::from_mode(0o666))
            .await
            .unwrap();
        assert_eq!(scan(root, owner, pins).await, Err(NOT_INSTALLED));
    }

    #[tokio::test]
    async fn digest_reader_refuses_oversize_non_files_and_symlinks() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("file");
        fs::write(&file, "abc").await.unwrap();
        assert_eq!(digest(&file, 3, NOT_INSTALLED).await, Ok(ABC.into()));
        assert_eq!(digest(&file, 2, NOT_INSTALLED).await, Err(NOT_INSTALLED));
        assert_eq!(
            digest(root.path(), 8192, NOT_INSTALLED).await,
            Err(NOT_INSTALLED)
        );
        let alias = root.path().join("alias");
        fs::symlink(&file, &alias).await.unwrap();
        assert_eq!(digest(&alias, 3, NOT_INSTALLED).await, Err(NOT_INSTALLED));
    }
}
