use std::{fs, io::ErrorKind, net::SocketAddr};

use p256::{
    SecretKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use tempfile::TempDir;

use super::{InputError, PrivateBrokerConfig, PrivateBrokerError};
use crate::hosted_approval::{
    ApprovalError, ApprovalPurpose, BrowserProof, InstallationId, PairwiseSubject, ServerTime,
    TabProof, WorkshopOrigin,
    broker::{BrokerStore, BrokerStoreError, ConfirmedIdentity, RegisteredWorkshop},
    deployment::{WorkshopRegistrationError, workshop_registration},
    tests::https::tls,
};

const ID: uuid::Uuid = uuid::Uuid::from_u128(0xcaf11259_0913_42e5_950d_f94292a48160);
const WORKSHOP: &str = "https://workshop.invalid:7443";
const ISSUER: &str = "https://identity.invalid";
const SIGNER: &str = "result";

struct Fixture {
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let result = SecretKey::from_slice(&[3; 32]).unwrap();
        let install = SecretKey::from_slice(&[4; 32]).unwrap();
        for (name, key) in [("result", result), ("installation", install)] {
            let private = key.to_pkcs8_pem(LineEnding::LF).unwrap();
            let public = key.public_key().to_public_key_pem(LineEnding::LF).unwrap();
            fs::write(
                dir.path().join(format!("{name}-private.pem")),
                private.as_bytes(),
            )
            .unwrap();
            fs::write(dir.path().join(format!("{name}-public.pem")), public).unwrap();
        }
        fs::write(dir.path().join("google-secret"), "fixture-google\n").unwrap();
        fs::write(dir.path().join("github-secret"), "fixture-github\n").unwrap();
        Self { dir }
    }

    fn workshop(&self, issuer: &str) -> String {
        format!(
            r#"
installation_id = "{ID}"
workshop_origin = "{WORKSHOP}"
broker_origin = "{issuer}"

[installation_signing_key]
key_id = "installation"
private_key_file = "installation-private.pem"

[broker_public_keys]
{SIGNER} = "result-public.pem"
"#
        )
    }

    fn broker(&self, issuer: &str) -> String {
        format!(
            r#"
bind = "127.0.0.1:8181"
broker_origin = "{issuer}"
sqlite_path = "broker.sqlite3"

[result_signing_key]
key_id = "{SIGNER}"
private_key_file = "result-private.pem"

[providers.google]
client_id = "google-test-app"
client_secret_file = "google-secret"

[providers.github]
client_id = "github-test-app"
client_secret_file = "github-secret"

{}"#,
            self.entry()
        )
    }

    fn entry(&self) -> String {
        format!(
            r#"
[[verified_workshops]]
installation_id = "{ID}"
workshop_origin = "{WORKSHOP}"

[verified_workshops.public_keys]
installation = "installation-public.pem"
"#
        )
    }

    fn write(&self, name: &str, text: &str) -> std::path::PathBuf {
        let path = self.dir.path().join(name);
        fs::write(&path, text).unwrap();
        path
    }

    fn read_broker(&self, toml: &str) -> Result<PrivateBrokerConfig, PrivateBrokerError> {
        PrivateBrokerConfig::read(&self.write("broker.toml", toml))
    }
}

fn current_time() -> ServerTime {
    ServerTime::from_unix_seconds(1_000)
}

fn registered_workshop() -> RegisteredWorkshop {
    RegisteredWorkshop::verified(
        InstallationId::from_uuid(ID),
        WorkshopOrigin::parse(WORKSHOP).unwrap(),
    )
}

#[tokio::test]
async fn the_broker_router_reopens_its_database_and_only_polls_for_the_pinned_installation_key() {
    let fixture = Fixture::new();
    let listener = tls::Loopback::bind().await;
    let issuer = format!("{ISSUER}:{}", listener.address.port());
    let config = fixture.broker(&issuer);
    let workshop = fixture.workshop(&issuer);
    let path = fixture.write("workshop.toml", &workshop);
    let client = workshop_registration(&path, WORKSHOP).unwrap();
    let pending = client
        .start(
            ApprovalPurpose::SignIn,
            &BrowserProof::from_bytes([1; 32]),
            &TabProof::from_bytes([2; 32]),
            current_time(),
            None,
        )
        .unwrap();
    let startup = fixture.read_broker(&config).unwrap();
    assert_eq!(startup.bind(), SocketAddr::from(([127, 0, 0, 1], 8181)));
    let broker = startup.into_http(current_time).await.unwrap();
    broker
        .register(&registered_workshop(), pending.request())
        .await
        .unwrap();
    drop(broker);
    let reopened = fixture
        .read_broker(&config)
        .unwrap()
        .into_http(current_time)
        .await
        .unwrap();
    assert_eq!(
        reopened.poll_endpoint().as_str(),
        format!("{issuer}/approvals/poll")
    );
    let server = listener.serve(reopened.router());
    let http = server.client();
    let reply = client
        .poll(&pending, current_time())
        .unwrap()
        .retrieve(&http)
        .await
        .unwrap();
    assert!(
        reply.is_none(),
        "a registered, unapproved request stays pending after reopen"
    );

    // Keep the identity and key selector but replace the Workshop private key.
    let wrong = SecretKey::from_slice(&[7; 32])
        .unwrap()
        .to_pkcs8_pem(LineEnding::LF)
        .unwrap();
    fixture.write("installation-private.pem", wrong.as_str());
    let wrong_client = workshop_registration(&path, WORKSHOP).unwrap();
    let denied = wrong_client
        .poll(&pending, current_time())
        .unwrap()
        .retrieve(&http)
        .await;
    server.stop().await;
    assert!(matches!(denied, Err(ApprovalError::BrokerDenied)));
}

#[tokio::test]
async fn the_workshops_file_pins_the_key_that_signs_the_result() {
    let fixture = Fixture::new();
    let listener = tls::Loopback::bind().await;
    let issuer = format!("{ISSUER}:{}", listener.address.port());
    let broker_toml = fixture.broker(&issuer);
    let workshop_toml = fixture.workshop(&issuer);
    let path = fixture.write("workshop.toml", &workshop_toml);
    let client = workshop_registration(&path, WORKSHOP).unwrap();
    let browser = BrowserProof::from_bytes([1; 32]);
    let tab = TabProof::from_bytes([2; 32]);
    let mut pending = client
        .start(
            ApprovalPurpose::SignIn,
            &browser,
            &tab,
            current_time(),
            None,
        )
        .unwrap();
    let broker = fixture
        .read_broker(&broker_toml)
        .unwrap()
        .into_http(current_time)
        .await
        .unwrap();
    let installation = registered_workshop();
    broker
        .register(&installation, pending.request())
        .await
        .unwrap();

    // Stand in for upstream confirmation at the existing store boundary. The result still uses
    // the configured broker signer, crosses HTTPS and must pass the configured Workshop pin.
    let config = fixture.read_broker(&broker_toml).unwrap();
    let pool =
        sqlx::SqlitePool::connect_with(super::database_options(&config.sqlite_path).await.unwrap())
            .await
            .unwrap();
    let store = BrokerStore::open(pool).await.unwrap();
    let subject = PairwiseSubject::from_uuid(uuid::Uuid::from_u128(91));
    let identity = ConfirmedIdentity::verified(
        &installation,
        pending.request().id(),
        subject,
        crate::hosted_approval::HostedProvider::Github,
        None,
    );
    let signed_id = store
        .confirm(identity, &config.signer, current_time)
        .await
        .unwrap();
    let server = listener.serve(broker.router());
    let http = server.client();

    // Changing only the verification key under its existing ID must refuse the same proof.
    let wrong = SecretKey::from_slice(&[8; 32])
        .unwrap()
        .public_key()
        .to_public_key_pem(LineEnding::LF)
        .unwrap();
    fixture.write("result-public.pem", &wrong);
    let wrong_client = workshop_registration(&path, WORKSHOP).unwrap();
    let rejected = wrong_client
        .poll(&pending, current_time())
        .unwrap()
        .retrieve(&http)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        wrong_client.finish(&mut pending, rejected, &browser, &tab, current_time()),
        Err(ApprovalError::Unverified(_))
    ));
    let result = client
        .poll(&pending, current_time())
        .unwrap()
        .retrieve(&http)
        .await
        .unwrap()
        .unwrap();
    server.stop().await;
    let evidence = client
        .finish(&mut pending, result, &browser, &tab, current_time())
        .unwrap();
    assert_eq!(evidence.result_id(), signed_id);
    assert_eq!(evidence.subject(), subject);
}

#[tokio::test]
async fn a_database_with_another_owners_schema_is_not_opened_by_the_runner() {
    let fixture = Fixture::new();
    let config = fixture.read_broker(&fixture.broker(ISSUER)).unwrap();
    let pool =
        sqlx::SqlitePool::connect_with(super::database_options(&config.sqlite_path).await.unwrap())
            .await
            .unwrap();
    sqlx::raw_sql("CREATE TABLE other_owner (id INTEGER NOT NULL)")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    assert!(matches!(
        config.into_http(current_time).await,
        Err(PrivateBrokerError::Store(BrokerStoreError::DatabaseOwner))
    ));
}

#[test]
fn a_registry_cannot_advertise_the_workshop_on_the_brokers_hostname_at_another_port() {
    let fixture = Fixture::new();
    let broker = fixture.broker("https://workshop.invalid:1443");
    assert!(matches!(
        fixture.read_broker(&broker),
        Err(PrivateBrokerError::Input(InputError::SharedHostname))
    ));
}

#[test]
fn a_malformed_explicit_registry_or_public_listener_cannot_open_the_broker_database() {
    let fixture = Fixture::new();
    let config = fixture.broker(ISSUER);
    let duplicated = format!("{config}{}", fixture.entry());
    assert!(matches!(
        fixture.read_broker(&duplicated),
        Err(PrivateBrokerError::DuplicateRegistration)
    ));
    assert!(matches!(
        fixture.read_broker(&config.replace("127.0.0.1:8181", "0.0.0.0:8181")),
        Err(PrivateBrokerError::Bind)
    ));
    assert!(!fixture.dir.path().join("broker.sqlite3").exists());
}

#[test]
fn an_empty_registry_cannot_start_a_broker() {
    let fixture = Fixture::new();
    let config = fixture.broker(ISSUER);
    let without_registrations = config.strip_suffix(fixture.entry().as_str()).unwrap();
    let empty = format!("verified_workshops = []\n{without_registrations}");
    assert!(matches!(
        fixture.read_broker(&empty),
        Err(PrivateBrokerError::EmptyRegistry)
    ));
}

#[test]
fn the_nil_uuid_cannot_identify_a_registered_workshop() {
    let fixture = Fixture::new();
    let config = fixture
        .broker(ISSUER)
        .replace(&ID.to_string(), &uuid::Uuid::nil().to_string());
    assert!(matches!(
        fixture.read_broker(&config),
        Err(PrivateBrokerError::Input(InputError::InstallationId))
    ));
}

#[test]
fn a_provider_secret_must_be_readable_from_its_configured_file() {
    let fixture = Fixture::new();
    let config = fixture.broker(ISSUER);
    fs::remove_file(fixture.dir.path().join("github-secret")).unwrap();
    assert!(matches!(
        fixture.read_broker(&config),
        Err(PrivateBrokerError::Input(InputError::File {
            field: "providers.github.client_secret_file",
            source
        })) if source.kind() == ErrorKind::NotFound
    ));
}

#[test]
fn a_provider_requires_a_nonblank_client_id_and_secret_without_embedded_whitespace() {
    let fixture = Fixture::new();
    let config = fixture.broker(ISSUER);
    let invalid_id = config.replace("google-test-app", "google test app");
    assert!(matches!(
        fixture.read_broker(&invalid_id),
        Err(PrivateBrokerError::ProviderCredentials {
            provider: "providers.google.client_secret_file"
        })
    ));
    for invalid in [" \n", "two words\n"] {
        fixture.write("google-secret", invalid);
        assert!(matches!(
            fixture.read_broker(&config),
            Err(PrivateBrokerError::ProviderCredentials {
                provider: "providers.google.client_secret_file"
            })
        ));
    }
}

#[test]
fn the_broker_requires_a_persistent_sqlite_path() {
    let fixture = Fixture::new();
    let config = fixture.broker(ISSUER).replace("broker.sqlite3", ":memory:");
    assert!(matches!(
        fixture.read_broker(&config),
        Err(PrivateBrokerError::DatabasePath)
    ));
}

#[tokio::test]
async fn the_broker_does_not_create_a_missing_sqlite_parent_directory() {
    let fixture = Fixture::new();
    let config = fixture
        .broker(ISSUER)
        .replace("broker.sqlite3", "missing/broker.sqlite3");
    assert!(matches!(
        fixture.read_broker(&config).unwrap().into_http(current_time).await,
        Err(PrivateBrokerError::DatabaseFile(source)) if source.kind() == ErrorKind::NotFound
    ));
    assert!(!fixture.dir.path().join("missing").exists());
}

#[tokio::test]
async fn the_broker_refuses_a_directory_as_its_sqlite_file() {
    let fixture = Fixture::new();
    tokio::fs::create_dir(fixture.dir.path().join("broker.sqlite3"))
        .await
        .unwrap();
    let config = fixture.read_broker(&fixture.broker(ISSUER)).unwrap();
    assert!(matches!(
        config.into_http(current_time).await,
        Err(PrivateBrokerError::DatabasePath)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn the_broker_refuses_an_existing_sqlite_file_readable_by_others() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new();
    let path = fixture.dir.path().join("broker.sqlite3");
    tokio::fs::write(&path, []).await.unwrap();
    tokio::fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
        .await
        .unwrap();
    let config = fixture.read_broker(&fixture.broker(ISSUER)).unwrap();
    assert!(matches!(
        config.into_http(current_time).await,
        Err(PrivateBrokerError::DatabasePermissions)
    ));
}

#[test]
fn the_broker_rejects_a_workshop_private_key_instead_of_a_public_key() {
    let fixture = Fixture::new();
    let broker = fixture
        .broker(ISSUER)
        .replace("installation-public.pem", "installation-private.pem");
    assert!(matches!(
        fixture.read_broker(&broker),
        Err(PrivateBrokerError::Input(InputError::PublicKey {
            field: "verified_workshops.public_keys",
            ..
        }))
    ));
}

#[test]
fn the_workshop_refuses_a_broker_pin_that_reuses_its_installation_signer() {
    let fixture = Fixture::new();
    let workshop = fixture
        .workshop(ISSUER)
        .replace("result-public.pem", "installation-public.pem");
    assert!(matches!(
        workshop_registration(&fixture.write("workshop.toml", &workshop), WORKSHOP),
        Err(WorkshopRegistrationError::Input(
            InputError::SharedSigningKey {
                field: "broker_public_keys"
            }
        ))
    ));
}

#[test]
fn invalid_toml_diagnostics_do_not_expose_accidentally_pasted_credentials() {
    let fixture = Fixture::new();
    let secret = "fixture-never-print";
    let text = format!("client_secret = \"{secret}\"\n{}", fixture.broker(ISSUER));
    let Err(error @ PrivateBrokerError::Input(InputError::Toml(_))) = fixture.read_broker(&text)
    else {
        panic!("inline secrets are not permitted");
    };
    // allow-text-assert: a diagnostic must not copy the accidentally pasted secret.
    assert!(!format!("{error}: {error:?}").contains(secret));
}

#[test]
fn a_loaded_signing_key_redacts_its_material_from_debug() {
    let fixture = Fixture::new();
    let path = fixture.write(
        "key.toml",
        "key_id = \"signer\"\nprivate_key_file = \"result-private.pem\"\n",
    );
    let (files, input) = super::Files::read(&path).unwrap();
    let signing = files.signing(input, "key").unwrap();
    assert_eq!(format!("{signing:?}"), "SigningKey { .. }");
}
