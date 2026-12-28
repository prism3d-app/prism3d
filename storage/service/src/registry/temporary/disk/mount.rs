use super::*;
use rustix::io::Errno;

impl Directory {
    pub(in crate::registry::temporary) fn open(
        path: PathBuf,
        marker: RootMarkerId,
        library: &File,
        mode: Mount,
    ) -> Result<Self, MountError> {
        let device = library.metadata().map_err(io_error)?.dev();
        let root = private_directory(&path, device)?;
        match crate::read_marker(&root, root::MARKER).map_err(io_error)? {
            Some(found) if mode.accepts_marker() && found == marker => (),
            Some(_) => return Err(StorageError::WrongRoot.into()),
            None => root::install_marker(&root, marker).or(Err(StorageError::WrongRoot))?,
        }
        let writer = regular_file(&root, root::MARKER.as_ref()).map_err(io_error)?;
        writer.try_lock().or(Err(StorageError::Conflict))?;
        let directory = Self {
            path,
            root,
            marker,
            writer,
            gate: Mutex::new(()),
            publication: AtomicU64::new(0),
        };
        directory.verified()?;
        probe_preallocation(&directory.root)?;
        Ok(directory)
    }
}

fn private_directory(path: &Path, device: u64) -> Result<File, StorageError> {
    let parent =
        crate::directory(path.parent().ok_or(StorageError::WrongRoot)?).map_err(io_error)?;
    if parent.metadata().map_err(io_error)?.dev() != device {
        return Err(StorageError::WrongRoot);
    }
    let leaf = path.file_name().ok_or(StorageError::WrongRoot)?;
    match fs::mkdirat(&parent, leaf, Mode::RWXU) {
        Ok(()) => parent.sync_all().map_err(io_error)?,
        Err(Errno::EXIST) => (),
        Err(error) => return Err(io_error(error)),
    }
    let root = File::from(
        fs::openat(parent, leaf, crate::directory_flags(), Mode::empty()).map_err(io_error)?,
    );
    let metadata = root.metadata().map_err(io_error)?;
    if metadata.dev() != device || metadata.mode() & 0o777 != 0o700 {
        return Err(StorageError::WrongRoot);
    }
    Ok(root)
}

fn probe_preallocation(root: &File) -> Result<(), MountError> {
    // Use an anonymous file for the probe. ENOSPC is a per-slice refusal,
    // not evidence that the filesystem lacks the preallocation operation.
    let name = leaf(Uuid::new_v4().into());
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let fd = fs::openat(root, name.as_str(), flags, Mode::RUSR | Mode::WUSR).map_err(io_error)?;
    fs::unlinkat(root, name, AtFlags::empty()).map_err(io_error)?;
    check_probe(fs::fallocate(fd, FallocateFlags::empty(), 0, BLOCK))
}

fn check_probe(result: Result<(), Errno>) -> Result<(), MountError> {
    match result {
        Ok(()) | Err(Errno::NOSPC | Errno::DQUOT) => Ok(()),
        Err(_) => Err(MountError::Preallocation),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguish_a_full_volume_from_an_unsupported_one() {
        assert_eq!(check_probe(Err(Errno::NOSPC)), Ok(()));
        assert_eq!(
            check_probe(Err(Errno::OPNOTSUPP)),
            Err(MountError::Preallocation)
        );
    }

    #[test]
    fn never_create_a_directory_on_an_unverified_device() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().canonicalize().unwrap().join("slices");
        assert_eq!(
            private_directory(&path, u64::MAX).unwrap_err(),
            StorageError::WrongRoot
        );
        assert!(!path.exists());
    }
}
