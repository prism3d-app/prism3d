use std::{env::VarError, path::Path};

use p256::{
    SecretKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use prism3d_identity::hosted_approval::{
    ApprovalPurpose, BrowserProof, InstallationId, ServerTime, TabProof,
    deployment::{InputError, WorkshopRegistrationError},
};
use uuid::Uuid;

use super::{BundleConfig, StartupError, deployment};

const ORIGIN: &str = "https://workshop.example:8443";
const INSTALLATION: Uuid = Uuid::from_u128(0x9bc16bb9_cc7c_424b_95d5_f94241a441cf);

fn workshop_deployment<'a>(
    path: &'a Path,
    public_url: &'a str,
) -> impl Fn(&str) -> Result<String, VarError> + 'a {
    move |name| match name {
        "PRISM3D_HOSTED_APPROVALS_FILE" => Ok(path.to_str().unwrap().into()),
        "PRISM3D_PUBLIC_URL" => Ok(public_url.into()),
        _ => deployment(name),
    }
}

fn registration(dir: &Path) -> std::path::PathBuf {
    let text = format!(
        r#"
installation_id = "{INSTALLATION}"
workshop_origin = "{ORIGIN}"
broker_origin = "https://identity.example"

[installation_signing_key]
key_id = "workshop-a"
private_key_file = "workshop-private.pem"

[broker_public_keys]
initial = "broker-public.pem"
"#
    );
    let path = dir.join("workshop.toml");
    std::fs::write(&path, text).unwrap();
    path
}

fn write_keys(dir: &Path) {
    let installation = SecretKey::from_slice(&[2; 32]).unwrap();
    let private = installation.to_pkcs8_pem(LineEnding::LF).unwrap();
    std::fs::write(dir.join("workshop-private.pem"), private.as_bytes()).unwrap();
    let broker = SecretKey::from_slice(&[3; 32]).unwrap().public_key();
    let public = broker.to_public_key_pem(LineEnding::LF).unwrap();
    std::fs::write(dir.join("broker-public.pem"), public).unwrap();
}

#[tokio::test]
async fn the_bundle_host_uses_its_explicit_registered_installation_and_origin() {
    let dir = tempfile::tempdir().unwrap();
    let path = registration(dir.path());
    write_keys(dir.path());
    let config = BundleConfig::read(workshop_deployment(&path, ORIGIN)).unwrap();
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy(config.database.postgres_url().unwrap())
        .unwrap();
    let host = config
        .identity
        .into_host(pool.into(), dir.path(), "index.html")
        .unwrap();
    let approval = host
        .hosted_approvals
        .expect("the configured registration is attached to the actual Host")
        .start(
            ApprovalPurpose::SignIn,
            &BrowserProof::from_bytes([4; 32]),
            &TabProof::from_bytes([5; 32]),
            ServerTime::from_unix_seconds(123),
            None,
        )
        .unwrap();
    assert_eq!(
        approval.request().installation(),
        InstallationId::from_uuid(INSTALLATION)
    );
    assert_eq!(approval.request().origin().as_str(), ORIGIN);
}

#[test]
fn a_registrations_origin_must_equal_the_configured_external_origin() {
    let dir = tempfile::tempdir().unwrap();
    let path = registration(dir.path());
    write_keys(dir.path());
    for wrong in [
        "https://workshop.example",
        "https://Workshop.example:8443",
        "http://localhost",
    ] {
        assert!(matches!(
            BundleConfig::read(workshop_deployment(&path, wrong)),
            Err(StartupError::HostedApprovals(
                WorkshopRegistrationError::OriginMismatch
            ))
        ));
    }
}

#[test]
fn a_named_but_unreadable_registration_cannot_silently_disable_the_feature() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("absent.toml");
    assert!(matches!(
        BundleConfig::read(workshop_deployment(&path, ORIGIN)),
        Err(StartupError::HostedApprovals(WorkshopRegistrationError::Input(
            InputError::File { field: "configuration file", source }
        ))) if source.kind() == std::io::ErrorKind::NotFound
    ));
}

#[test]
fn an_invalid_config_path_is_not_equivalent_to_an_unset_variable() {
    let invalid_env = |name: &str| match name {
        "PRISM3D_HOSTED_APPROVALS_FILE" => Err(VarError::NotUnicode("fixture".into())),
        _ => deployment(name),
    };
    assert!(matches!(
        BundleConfig::read(invalid_env),
        Err(StartupError::HostedApprovalsPath)
    ));
    assert!(matches!(
        BundleConfig::read(workshop_deployment(Path::new(" "), ORIGIN)),
        Err(StartupError::HostedApprovals(
            WorkshopRegistrationError::Input(InputError::EmptyPath {
                field: "configuration file"
            })
        ))
    ));
}
