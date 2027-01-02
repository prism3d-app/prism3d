use std::sync::Arc;

use filament::catalog::Catalog;
use filament_service::{
    Database,
    inventory::{WearPort, fence_divergent_restore},
};
use prism3d_contracts::{
    filament::{
        abrasiveness_v1::{Answer, Basis, ReadError, WearReader, bind_wear_reader},
        ledger_v1::{LedgerAction, LedgerCommand, ResolveAttribution, UsageLedger},
    },
    machines::{ReportedTag, materials_v1::Occupancy},
};
use uuid::Uuid;

use super::{Fixture, Subject, at, source, spool};

const RED: &str = "0f6c2f6e-0001-4000-8000-000000000001";
const JADE: &str = "0f6c2f6e-0001-4000-8000-000000000002";

fn catalog(red: bool, version: &str) -> Arc<Catalog> {
    let folder = tempfile::tempdir().unwrap();
    let rows = format!(
        "{}\nINSERT INTO color_abrasiveness(color_id,abrasive,basis,source,rule) VALUES \
         ('{RED}',{},'database','ofdb',NULL), ('{JADE}',0,'rule',NULL,'abrasiveness/2');",
        test_support::CATALOG_ROWS,
        u8::from(red),
    );
    test_support::write_catalog(folder.path(), test_support::CATALOG_SCHEMA, &rows);
    let manifest = folder.path().join(filament::catalog::MANIFEST);
    let mut json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    json["version"] = version.into();
    std::fs::write(manifest, json.to_string()).unwrap();
    Arc::new(Catalog::open(folder.path()).unwrap().unwrap())
}

async fn tagged(db: &Database, color: &str, tag: &ReportedTag) -> Uuid {
    let stock = spool(db, 1000).await;
    crate::owner_sql!(
        db,
        |time| sqlx::query("update spools set catalog_id = $2, created_at = $3 where id = $1")
            .bind(stock)
            .bind(Uuid::parse_str(color).unwrap())
            .bind(time(at(0))),
        execute
    )
    .unwrap();
    crate::owner_sql!(
        db,
        |time| sqlx::query(
            "insert into spool_tags (id, spool_id, kind, value, created_at) values ($1,$2,$3,$4,$5)"
        )
        .bind(Uuid::new_v4())
        .bind(stock)
        .bind(&tag.kind)
        .bind(&tag.value)
        .bind(time(at(1))),
        execute
    )
    .unwrap();
    stock
}

#[tokio::test]
async fn scoped_read_keeps_distinct_evidence_after_a_spool_swap_and_catalog_refresh() {
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let subject = Subject::new();
    let first = subject.print(1, at(2), 76.0);
    let mut second = first.clone();
    second.fact_id = Uuid::new_v4().into();
    second.position.slot = 2.try_into().unwrap();
    let second_tag = ReportedTag {
        value: "0000000000000002".into(),
        ..source::tag()
    };
    second.tag = Some(second_tag.clone());
    tagged(db, RED, &source::tag()).await;
    tagged(db, JADE, &second_tag).await;
    fixture.source.occupancy(subject.occupied(at(2)));
    let mut second_slot = subject.occupied(at(2));
    second_slot.position = second.position.clone();
    second_slot.state = Occupancy::Loaded {
        tag: Some(second_tag.clone()),
    };
    fixture.source.occupancy(second_slot);
    fixture.source.usage(first.clone());
    fixture.source.usage(second);
    let initial = catalog(true, "2027.1.1");
    fixture.receiver().catch_up(db, &initial).await.unwrap();

    let (grant, access) = bind_wear_reader();
    let port = WearPort::new(db.clone(), access);
    let job = first.job_id;
    let machine = first.machine_id;
    assert!(
        port.evidence(&grant, Uuid::new_v4().into(), job)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        port.evidence(&grant, machine, Uuid::new_v4().into())
            .await
            .unwrap()
            .is_empty()
    );
    let original = port.evidence(&grant, machine, job).await.unwrap();
    assert_eq!(original.len(), 2);
    assert_eq!(original[0].key, fixture.key(&subject));
    let red = original[0].material.as_ref().unwrap();
    assert_eq!(red.color_id, RED);
    assert_eq!(red.catalog_version, "2027.1.1");
    assert_eq!(
        red.answer,
        Some(Answer {
            abrasive: true,
            basis: Basis::Sourced {
                source: "ofdb".into(),
                url: None,
                quote: None
            },
        })
    );
    assert_eq!(
        original[1].material.as_ref().unwrap().answer,
        Some(Answer {
            abrasive: false,
            basis: Basis::Rule {
                rule: "abrasiveness/2".into()
            },
        })
    );

    let mut swapped = subject.occupied(at(3));
    swapped.state = Occupancy::Loaded {
        tag: Some(second_tag),
    };
    fixture.source.occupancy(swapped);
    fixture.source.usage(subject.print(2, at(2), 74.0));
    fixture.source.usage(first);
    let newer = catalog(false, "2027.1.2");
    fixture.receiver().catch_up(db, &newer).await.unwrap();
    let revised = port.evidence(&grant, machine, job).await.unwrap();
    assert_ne!(revised[0].revision, original[0].revision);
    assert_eq!(revised[0].material, original[0].material);
    assert_eq!(revised[1], original[1]);
}

#[tokio::test]
async fn the_read_refuses_the_wrong_binding_before_consulting_a_fenced_owner() {
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let (grant, access) = bind_wear_reader();
    let (foreign, _) = bind_wear_reader();
    let port = WearPort::new(db.clone(), access);
    let usage = Subject::new().print(1, at(2), 76.0);
    let (machine, job) = (usage.machine_id, usage.job_id);
    assert!(
        port.evidence(&grant, machine, job)
            .await
            .unwrap()
            .is_empty()
    );
    fence_divergent_restore(db).await.unwrap();
    assert_eq!(
        port.evidence(&foreign, machine, job).await,
        Err(ReadError::Forbidden)
    );
    assert_eq!(
        port.evidence(&grant, machine, job).await,
        Err(ReadError::Unavailable)
    );
}

#[tokio::test]
async fn a_late_catalog_link_does_not_backfill_an_already_printed_spool() {
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let subject = Subject::new();
    let stock = tagged(db, RED, &source::tag()).await;
    crate::owner_sql!(
        db,
        |time| sqlx::query(
            "insert into spool_events (id, spool_id, kind, created_at) values ($1,$2,'linked',$3)"
        )
        .bind(Uuid::new_v4())
        .bind(stock)
        .bind(time(at(3))),
        execute
    )
    .unwrap();
    fixture.source.occupancy(subject.occupied(at(2)));
    let usage = subject.print(1, at(2), 76.0);
    fixture.source.usage(usage.clone());
    fixture
        .receiver()
        .catch_up(db, &catalog(true, "2027.1.1"))
        .await
        .unwrap();
    let (grant, access) = bind_wear_reader();
    let read = WearPort::new(db.clone(), access)
        .evidence(&grant, usage.machine_id, usage.job_id)
        .await
        .unwrap();
    assert_eq!(read.len(), 1);
    assert!(read[0].material.is_none());
    assert_eq!(super::weight(db, stock).await, Some(960_000));
}

#[tokio::test]
async fn explicit_attribution_can_resolve_a_previously_unknown_material() {
    let fixture = Fixture::new().await;
    let db = &fixture.db.pool;
    let subject = Subject::new();
    let stock = tagged(db, JADE, &source::tag()).await;
    let usage = subject.print(1, at(2), 76.0);
    fixture.source.usage(usage.clone());
    let catalog = catalog(true, "2027.1.1");
    fixture.receiver().catch_up(db, &catalog).await.unwrap();
    let (grant, access) = bind_wear_reader();
    let port = WearPort::new(db.clone(), access);
    let (machine, job) = (usage.machine_id, usage.job_id);
    let unknown = port.evidence(&grant, machine, job).await.unwrap().remove(0);
    assert_eq!(unknown.material, None);
    let owner = fixture.owner_with_catalog(None, None, catalog);
    let caller = fixture.caller();
    owner
        .apply(
            &caller,
            LedgerCommand {
                id: Uuid::new_v4().into(),
                action: LedgerAction::Resolve(ResolveAttribution {
                    key: unknown.key,
                    expected: unknown.revision,
                    spool: stock.into(),
                }),
            },
        )
        .await
        .unwrap();
    let resolved = port.evidence(&grant, machine, job).await.unwrap().remove(0);
    assert_eq!(resolved.key, unknown.key);
    assert_ne!(resolved.revision, unknown.revision);
    assert_eq!(resolved.material.unwrap().color_id, JADE);
}
