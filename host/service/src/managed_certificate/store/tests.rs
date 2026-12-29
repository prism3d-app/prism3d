use std::os::unix::fs::symlink;

use rcgen::PublicKeyData;

use super::*;

#[test]
fn interrupted_write_and_uncommitted_temp_file_are_not_restored() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("https");
    let store = Store::open(&directory).unwrap();
    // The bytes stand for a previously validated chain. TLS verification is tested
    // at the lifecycle boundary rather than by this serialization test.
    let name = DnsName::try_from("installation.workshop.example").unwrap();
    let key = KeyPair::generate().unwrap();
    let chain = [CertificateDer::from(vec![1, 2, 3])];
    store.save(&name, &key, &chain).unwrap();

    let result = store.replace(|file| {
        file.write_all(b"partially written enrollment")?;
        Err(io::ErrorKind::WriteZero.into())
    });
    assert!(matches!(
        result,
        Err(StoreError::Io(error)) if error.kind() == io::ErrorKind::WriteZero
    ));
    // Simulate a process stopping before the temporary file can be cleaned up.
    let mut interrupted = tempfile::NamedTempFile::new_in(&directory).unwrap();
    interrupted.write_all(b"uncommitted enrollment").unwrap();
    interrupted.keep().unwrap();
    drop(store);

    let reopened = Store::open(&directory).unwrap();
    let persisted = reopened.load().unwrap().unwrap();
    assert_eq!(persisted.name, name);
    assert_eq!(
        persisted.key.subject_public_key_info(),
        key.subject_public_key_info()
    );
    assert_eq!(persisted.chain, chain);
    assert_eq!(
        directory.metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    let file_mode = directory
        .join(RECORD)
        .metadata()
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(file_mode & 0o777, 0o600);
}

#[test]
fn one_private_state_directory_has_one_writer() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("https");
    let store = Store::open(&directory).unwrap();
    assert!(matches!(Store::open(&directory), Err(StoreError::InUse)));
    drop(store);

    let alias = root.path().join("alias");
    symlink(&directory, &alias).unwrap();
    assert!(matches!(Store::open(&alias), Err(StoreError::NotPrivate)));
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(matches!(
        Store::open(&directory),
        Err(StoreError::NotPrivate)
    ));
}

#[test]
fn restore_rejects_unprotected_oversized_and_incomplete_records() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("https");
    let store = Store::open(&directory).unwrap();
    let path = directory.join(RECORD);
    let outside = root.path().join("outside");
    fs::write(&outside, b"not local enrollment").unwrap();
    symlink(outside, &path).unwrap();
    assert!(matches!(store.load(), Err(StoreError::NotPrivate)));
    fs::remove_file(&path).unwrap();
    fs::write(&path, b"not private").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(matches!(store.load(), Err(StoreError::NotPrivate)));

    store
        .replace(|file| file.set_len(MAX_RECORD_BYTES + 1))
        .unwrap();
    assert!(matches!(store.load(), Err(StoreError::TooLarge)));
    store
        .replace(|file| file.write_all(br#"{"name":"test.example","key":"corrupt-no-chain"}"#))
        .unwrap();
    assert!(matches!(
        store.load(),
        Err(StoreError::MalformedJson { line: 1, column }) if column > 0
    ));
    store
        .replace(|file| file.write_all(br#"{"name":"not a name","key":"AQID","chain":[]}"#))
        .unwrap();
    assert!(matches!(store.load(), Err(StoreError::Name(_))));
    store
        .replace(|file| file.write_all(br#"{"name":"test.example","key":"AQID","chain":[]}"#))
        .unwrap();
    assert!(matches!(store.load(), Err(StoreError::Key(_))));
}

#[test]
fn corrupt_key_encoding_reports_only_safe_diagnostics() {
    assert!(matches!(
        decode("!AAA".into()),
        Err(StoreError::EncodingSymbol(0))
    ));
    assert!(matches!(
        decode("/x==".into()),
        Err(StoreError::EncodingSymbol(1))
    ));
    assert!(matches!(
        decode("A".into()),
        Err(StoreError::EncodingLength(1))
    ));
    assert!(matches!(
        decode("AA".into()),
        Err(StoreError::EncodingPadding)
    ));
}

#[test]
fn a_corrupt_chain_is_rejected_even_with_a_valid_enrollment_key() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(&root.path().join("https")).unwrap();
    let key = KeyPair::generate().unwrap();
    let record = Record {
        name: "installation.workshop.example".into(),
        key: STANDARD.encode(key.serialized_der()),
        chain: vec!["!AAA".into()],
    };
    let bytes = serde_json::to_vec(&record).unwrap();
    store.replace(|file| file.write_all(&bytes)).unwrap();
    assert!(matches!(store.load(), Err(StoreError::EncodingSymbol(0))));
}

#[test]
fn a_generated_record_that_exceeds_the_read_limit_is_not_written() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(&root.path().join("https")).unwrap();
    let name = DnsName::try_from("installation.workshop.example").unwrap();
    let key = KeyPair::generate().unwrap();
    let large_chain = [CertificateDer::from(vec![0; 128 * 1024])];
    assert!(matches!(
        store.save(&name, &key, &large_chain),
        Err(StoreError::TooLarge)
    ));
    store.clear().unwrap();
    assert!(store.load().unwrap().is_none());
}

#[test]
fn storage_errors_are_not_treated_as_disabled_enrollment() {
    let root = tempfile::tempdir().unwrap();
    let directory = root.path().join("missing-parent").join("https");
    assert!(matches!(
        Store::open(&directory),
        Err(StoreError::Io(error)) if error.kind() == io::ErrorKind::NotFound
    ));
    let directory = root.path().join("https");
    let store = Store::open(&directory).unwrap();
    fs::create_dir(directory.join(RECORD)).unwrap();
    assert!(matches!(store.load(), Err(StoreError::NotPrivate)));
    assert!(matches!(
        store.clear(),
        Err(StoreError::Io(error)) if error.kind() != io::ErrorKind::NotFound
    ));
    let name = DnsName::try_from("installation.workshop.example").unwrap();
    let key = KeyPair::generate().unwrap();
    assert!(matches!(
        store.save(&name, &key, &[]),
        Err(StoreError::Io(_))
    ));
    assert!(directory.join(RECORD).is_dir());

    fs::rename(&directory, root.path().join("moved")).unwrap();
    fs::write(&directory, b"state directory replaced by a file").unwrap();
    assert!(matches!(
        store.load(),
        Err(StoreError::Io(error)) if error.kind() == io::ErrorKind::NotADirectory
    ));
}
