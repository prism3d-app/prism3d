use std::fs;
use std::os::unix::fs::symlink;

use super::*;

fn fixture(private: &tempfile::TempDir, secrets: &tempfile::TempDir) -> Mount {
    Mount {
        private: File::open(private.path()).unwrap(),
        secrets: secrets.path().canonicalize().unwrap(),
        origin: Some("https://workshop.example".into()),
    }
}

fn registration_files(directory: &std::path::Path) {
    fs::write(directory.join("client-id"), "fixture").unwrap();
    fs::write(directory.join("client-secret"), "fixture").unwrap();
}

#[test]
fn a_refresh_during_pin_or_before_read_reopens_the_whole_projection() {
    let private = tempfile::tempdir().unwrap();
    let secrets = tempfile::tempdir().unwrap();
    let path = secrets.path();
    let previous = path.join("..2026_12_27.001");
    let next = path.join("..2026_12_27.002");
    symlink("..2026_12_27.001", path.join("..data")).unwrap();
    let missed = fixture(&private, &secrets).pin();
    assert!(missed.secrets.is_none());
    fs::create_dir(&previous).unwrap();
    registration_files(&previous);
    let pinned = fixture(&private, &secrets).pin();
    assert!(pinned.secrets.is_some());

    fs::create_dir(&next).unwrap();
    registration_files(&next);
    let mut original = [0; 32];
    getrandom::fill(&mut original).unwrap();
    fs::write(next.join(SEARCH), STANDARD.encode(original)).unwrap();
    symlink("..2026_12_27.002", path.join("..data_tmp")).unwrap();
    fs::rename(path.join("..data_tmp"), path.join("..data")).unwrap();
    fs::remove_dir_all(previous).unwrap();

    for files in [missed, pinned] {
        let (search, registration) = files.load(true, false).unwrap();
        assert!(search.unwrap().0 == original);
        assert!(registration.is_some());
        assert!(!private.path().join(SEARCH).exists());
    }
}

#[test]
fn a_shadowed_recovery_key_still_cannot_be_used_for_community_grants() {
    let private = tempfile::tempdir().unwrap();
    let secrets = tempfile::tempdir().unwrap();
    registration_files(secrets.path());
    let broken = private.path().join(SEARCH);
    fs::write(&broken, "broken").unwrap();
    fs::set_permissions(broken, fs::Permissions::from_mode(0o600)).unwrap();
    let mut original = [0; 32];
    getrandom::fill(&mut original).unwrap();
    for name in [SEARCH, COMMUNITY] {
        fs::write(secrets.path().join(name), STANDARD.encode(original)).unwrap();
    }
    let load = || fixture(&private, &secrets).pin().load(true, true).unwrap();
    let (search, registration) = load();
    assert!(search.is_none());
    assert!(registration.is_none());

    getrandom::fill(&mut original).unwrap();
    fs::write(secrets.path().join(COMMUNITY), STANDARD.encode(original)).unwrap();
    let (search, registration) = load();
    assert!(search.is_none());
    assert!(registration.is_some());

    fs::write(secrets.path().join(SEARCH), "x".repeat(128)).unwrap();
    let (search, registration) = load();
    assert!(search.is_none());
    assert!(registration.is_some());
}
