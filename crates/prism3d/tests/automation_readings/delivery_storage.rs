//! The two supported local Storage mounts, without installing a package.

use super::*;
use prism3d_host::{HostPool, storage::Mount};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::{fs::DirBuilder, os::unix::fs::DirBuilderExt, path::Path};

const ADMIN: &str = "/api/storage/admin";
const WARNING: &str = "Prism3D: Storage space is low. Check Storage settings.";

struct Settings<'a> {
    router: Router,
    workshop: &'a Workshop,
}

impl Settings<'_> {
    async fn location(&self) -> Value {
        let response = request(&self.router, self.workshop, ADMIN, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), 8192).await.unwrap();
        let data: Value = serde_json::from_slice(&body).unwrap();
        let [location] = data["locations"].as_array().unwrap().as_slice() else {
            panic!("expected one local Storage destination: {data:?}");
        };
        location.clone()
    }

    async fn warn_at(&self, value: u8) {
        let location = self.location().await;
        let edit = json!({
            "action":"warning", "id":location["id"], "revision":location["revision"],
            "warning":{"kind":"percent","value":value}
        });
        let response = request(&self.router, self.workshop, ADMIN, Some(edit)).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    async fn set_quota(&self) {
        let local = self.location().await;
        let quota = json!({
            "action":"quota","id":local["id"],"revision":local["revision"],"bytes":"8192"
        });
        let response = request(&self.router, self.workshop, ADMIN, Some(quota)).await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }
}

fn prepare_clips(directory: &Path) {
    // The package requires a nominated private clips directory, not an
    // automatically created substitute on the host disk.
    DirBuilder::new().mode(0o700).create(directory).unwrap();
    DirBuilder::new()
        .mode(0o700)
        .create(directory.join("clips"))
        .unwrap();
}

async fn wait_for_failure(pool: &HostPool) {
    timeout(WAIT, async {
        loop {
            let sql = "select outcome from notification_receipts where caller='storage'";
            let outcome: Option<String> = match pool {
                HostPool::Sqlite(db) => sqlx::query_scalar(sql).fetch_optional(db).await,
                HostPool::Postgres(db) => sqlx::query_scalar(sql).fetch_optional(db).await,
            }
            .unwrap();
            if outcome.as_deref() == Some("failed") {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Host did not settle rejected Storage delivery");
}

async fn open_mount(product: ReleaseProduct, directory: &Path) -> Mount {
    match product {
        ReleaseProduct::Filament => Mount::standalone(None, |name| {
            (name == "PRISM3D_STORAGE_DIR").then(|| directory.into())
        })
        .await
        .unwrap()
        .unwrap(),
        ReleaseProduct::Printers => Mount::clips(directory.into(), None, Some(8192), None)
            .await
            .unwrap(),
        _ => unreachable!("these releases have no local Storage warning sender"),
    }
}

async fn wait_for_recovery(directory: &Path) {
    let db = SqlitePoolOptions::new()
        .connect_with(
            SqliteConnectOptions::new()
                .filename(directory.join("catalog.sqlite3"))
                .read_only(true),
        )
        .await
        .unwrap();
    timeout(WAIT, async {
        loop {
            let recovered: bool =
                sqlx::query_scalar("select low_space_action is null from storage_locations")
                    .fetch_one(&db)
                    .await
                    .unwrap();
            if recovered {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Storage did not close the persisted warning episode");
}

async fn reject_first_warning(provider: &mut Provider, pool: &HostPool) {
    let call = provider.receive().await;
    assert_eq!(call.body, json!({"topic":"bench","message":WARNING}));
    call.reply
        .send(StatusCode::BAD_REQUEST.into_response())
        .unwrap();
    wait_for_failure(pool).await;
}

async fn failure_and_recovery(product: ReleaseProduct) {
    let release = Release::new(product).await;
    let w = &release.site.workshop;
    let mut provider = Provider::start().await;
    release.add(&provider, true).await;
    let directory = w.files.path().canonicalize().unwrap().join("warnings");
    if product == ReleaseProduct::Printers {
        prepare_clips(&directory);
    }
    let settings = |mount: &Mount| Settings {
        router: prism3d_host::storage::local_routes(
            Arc::new(w.identity.clone()),
            Some(mount.clone()),
        ),
        workshop: w,
    };
    let start = |mount: &Mount| {
        assert!(mount.start_warnings(w.people.pool.clone(), Some(release.key.clone()), None));
    };
    let mount = open_mount(product, &directory).await;
    let admin = settings(&mount);
    if product == ReleaseProduct::Filament {
        admin.set_quota().await;
    }
    admin.warn_at(100).await;
    assert_eq!(admin.location().await["capacity"]["low"], true);
    start(&mount);
    reject_first_warning(&mut provider, &w.people.pool).await;

    // Restart the real worker on the original catalog. A fresh above-threshold
    // measurement ends the persisted episode without retrying the failure.
    admin.warn_at(99).await;
    assert_eq!(admin.location().await["capacity"]["low"], false);
    drop(admin);
    drop(mount);
    let mount = open_mount(product, &directory).await;
    start(&mount);
    wait_for_recovery(&directory).await;
    provider.silent();

    settings(&mount).warn_at(100).await;
    drop(mount);
    let mount = open_mount(product, &directory).await;
    start(&mount);
    provider.accept(WARNING).await;
    provider.silent();
}

#[tokio::test]
async fn standalone_filament_storage_warns_once_per_episode_even_after_provider_failure() {
    failure_and_recovery(ReleaseProduct::Filament).await;
}

#[tokio::test]
async fn printers_without_library_storage_warns_once_per_episode_even_after_provider_failure() {
    failure_and_recovery(ReleaseProduct::Printers).await;
}
