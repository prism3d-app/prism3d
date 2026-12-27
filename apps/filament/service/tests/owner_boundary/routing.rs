//! Exercise startup without making requests that themselves reconcile inventory.

use std::{sync::Arc, time::Duration};

use filament_service::{Settings, Sources, start_fixture_with_machines};
use prism3d_contracts::host::configuration_v1::bind_source_configuration;
use prism3d_host::HostSourceConfiguration;
use test_support::HostDatabase;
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
async fn mounted_receiver_recovers_corrections_without_an_editor_and_stops_on_unmount() {
    let host = HostDatabase::start_sqlite().await;
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let subject = Subject::new();
    let stock = spool(db, 1000).await;
    known_tag(db, stock, at(1)).await;
    fixture.source.occupancy(subject.occupied(at(2)));
    fixture.source.usage(subject.print(1, at(2), 76.0));
    let (sender, hints) = watch::channel(());
    let (_listener, routes) = start_fixture_with_machines(
        &settings(&fixture),
        Some(Arc::new(fixture.receiver())),
        sources(&host),
        hints,
    )
    .await
    .unwrap();
    // Committed before registration; no signal will ever arrive for this charge.
    timeout(Duration::from_secs(10), async {
        while weight(db, stock).await != Some(960_000) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();

    let correction = subject.print(2, at(2), 74.0);
    fixture.source.usage(correction.clone());
    fixture.source.usage(correction);
    sender.send_replace(());
    sender.send_replace(());
    timeout(Duration::from_secs(10), async {
        while weight(db, stock).await != Some(940_000) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!sender.is_closed());
    drop(routes);
    timeout(Duration::from_secs(5), sender.closed())
        .await
        .unwrap();
    assert_eq!(weight(db, stock).await, Some(940_000));
}
