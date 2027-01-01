//! Exercise startup without making requests that themselves reconcile inventory.

use std::{sync::Arc, time::Duration};

use filament_service::{Settings, Sources, start_fixture_with_machines};
use prism3d_contracts::host::configuration_v1::bind_source_configuration;
use prism3d_host::HostSourceConfiguration;
use test_support::{HostDatabase, without_auto_advance};
use tokio::{sync::watch, time::timeout};

use super::{Fixture, Subject, at, known_tag, spool, weight};

fn sources(host: &HostDatabase) -> Sources {
    let (grant, access) = bind_source_configuration();
    Sources::from_release(
        Arc::new(HostSourceConfiguration::new(host.pool.clone(), access)),
        grant,
    )
}

fn settings(fixture: &Fixture) -> Settings {
    Settings::from_lookup(|name| match name {
        "FILAMENT_MODE" => Some("bundled".into()),
        "PRISM3D_PUBLIC_URL" => Some("https://prism3d.example".into()),
        "FILAMENT_BIND" => Some("127.0.0.1:0".into()),
        "FILAMENT_CATALOG" => Some(test_support::catalog().display().to_string()),
        _ => fixture.db.setting(name),
    })
    .unwrap()
}

#[tokio::test]
async fn an_omitted_owner_registers_no_receiver() {
    let host = HostDatabase::start_sqlite().await;
    let fixture = Fixture::new().await;
    let (sender, hints) = watch::channel(());
    let (_listener, _routes) =
        start_fixture_with_machines(&settings(&fixture), None, sources(&host), hints)
            .await
            .unwrap();
    assert!(sender.is_closed());
}

#[tokio::test]
async fn an_unavailable_producer_allows_cached_reads_but_an_unreadable_receiver_does_not() {
    let host = HostDatabase::start_sqlite().await;
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let stock = spool(db, 1000).await;
    let code: String = crate::owner_sql!(
        db,
        sqlx::query_scalar("select code from spools where id = $1").bind(stock),
        fetch_one
    )
    .unwrap();
    fixture.source.down(true);
    let (_sender, hints) = watch::channel(());
    let (listener, routes) = start_fixture_with_machines(
        &settings(&fixture),
        Some(Arc::new(fixture.receiver())),
        sources(&host),
        hints,
    )
    .await
    .unwrap();
    let url = format!(
        "http://{}/api/filament/spools/{code}",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(filament_service::serve(listener, routes));
    let client = reqwest::Client::new();
    let request = |method| async {
        client
            .request(method, &url)
            .header("x-prism3d-role", "admin")
            .header("x-prism3d-profile", "00000000-0000-0000-0000-000000000001")
            .send()
            .await
            .unwrap()
            .status()
    };
    assert_eq!(request(reqwest::Method::GET).await, 200);
    assert_eq!(request(reqwest::Method::DELETE).await, 503);

    // The receiver now fails locally before it can read the producer.
    crate::owner_sql!(
        db,
        sqlx::query("alter table filament_machines_checkpoints rename to unavailable_checkpoints"),
        execute
    )
    .unwrap();
    assert_eq!(request(reqwest::Method::GET).await, 500);
    assert_eq!(request(reqwest::Method::DELETE).await, 500);
    assert_eq!(weight(db, stock).await, Some(1_000_000));
    server.abort();
}

#[tokio::test]
async fn mounted_receiver_recovers_corrections_without_an_editor_and_stops_on_unmount() {
    let host = HostDatabase::start_sqlite().await;
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let subject = Subject::new();
    let stock = spool(db, 1000).await;
    known_tag(db, stock, at(1)).await;
    fixture.source.occupancy(subject.occupied(at(2)));
    fixture.source.usage(subject.print(1, at(2), 76.0));
    tokio::time::pause();
    without_auto_advance(check_mount(&host, &fixture, &subject, stock))
        .await
        .expect("mounted receiver did not recover on the expected wake");
}

async fn check_mount(host: &HostDatabase, fixture: &Fixture, subject: &Subject, stock: uuid::Uuid) {
    let db = &fixture.db.pool;
    let (sender, hints) = watch::channel(());
    let (_listener, routes) = start_fixture_with_machines(
        &settings(fixture),
        Some(Arc::new(fixture.receiver())),
        sources(host),
        hints,
    )
    .await
    .unwrap();
    // Only the initial read can see this charge. No signal or timer fired.
    wait_for_balance(db, stock, 960_000).await;

    let correction = subject.print(2, at(2), 74.0);
    fixture.source.usage(correction.clone());
    fixture.source.usage(correction);
    sender.send_replace(());
    sender.send_replace(());
    // Still before the first tick: only the coalesced hint can prompt this read.
    wait_for_balance(db, stock, 940_000).await;

    fixture.source.usage(subject.print(3, at(2), 72.0));
    // Cross one deadline, allowing for Tokio's millisecond timer rounding.
    tokio::time::advance(Duration::from_secs(3)).await;
    wait_for_balance(db, stock, 920_000).await;
    assert!(!sender.is_closed());
    drop(routes);
    tokio::time::resume();
    timeout(Duration::from_secs(5), sender.closed())
        .await
        .unwrap();
    assert_eq!(weight(db, stock).await, Some(920_000));
}

async fn wait_for_balance(db: &filament_service::Database, stock: uuid::Uuid, expected: i64) {
    while weight(db, stock).await != Some(expected) {
        tokio::task::yield_now().await;
    }
}
