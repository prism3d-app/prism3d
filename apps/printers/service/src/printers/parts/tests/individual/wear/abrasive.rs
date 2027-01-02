use std::{future::Future, pin::Pin, sync::Mutex};
use std::{sync::Arc, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::filament::{
    abrasiveness_v1::{
        Answer, Basis, FilamentWearAccess, MachinesWearGrant, Material, ReadError, UsageEvidence,
        WearReader, bind_wear_reader,
    },
    ledger_v1::UsageKey,
};
use prism3d_contracts::machines::{
    JobId, MachineId,
    usage_v1::{UsageOutcome, UsageReader, bind_filament_usage},
};

use super::{Jobs, NozzlePath, NozzlePlan, Pool, PrinterStatus, Readings, Uuid, feed, json};
use crate::UsageFeed;
use crate::printers::parts::wear::{Reconciled, reconcile_one};
use crate::printers::status::{Feed, Position, Slot};
use crate::printers::usage::OccupancyStamps;

struct Owner {
    access: FilamentWearAccess,
    machine: MachineId,
    job: JobId,
    answer: Mutex<Result<Vec<UsageEvidence>, ReadError>>,
}

impl WearReader for Owner {
    fn evidence<'a>(
        &'a self,
        grant: &'a MachinesWearGrant,
        machine: MachineId,
        job: JobId,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<UsageEvidence>, ReadError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant)?;
            assert_eq!((machine, job), (self.machine, self.job));
            self.answer.lock().unwrap().clone()
        })
    }
}

fn observed(path: NozzlePath, second_path: NozzlePath) -> (PrinterStatus, OccupancyStamps) {
    let mut readings = Readings::default();
    readings.details.before_printing = true;
    let feeds = [
        crate::printers::status::NozzleFeed {
            millimeters: Some(1500),
            ..feed(path, "ams:0", 8000)
        },
        crate::printers::status::NozzleFeed {
            millimeters: Some(400),
            ..feed(second_path, "ams:1", 2000)
        },
    ];
    let mut stamps = OccupancyStamps::new();
    let mut positions = Vec::new();
    for f in &feeds {
        stamps.insert((f.holder.clone(), None, 1), Utc::now());
        readings.feeds.push(Feed {
            holder: f.holder.clone(),
            position: 1,
            grams: f.milligrams as f64 / 1000.0,
        });
        positions.push(Position {
            holder: f.holder.clone(),
            position: 1,
            slot: Slot {
                loaded: true,
                ..Slot::default()
            },
            ..Position::default()
        });
    }
    readings.positions = Some(positions);
    readings.nozzle_plan = Some(NozzlePlan::Routed(feeds.into()));
    let opening = PrinterStatus {
        state: "connected".into(),
        job_state: Some("printing".into()),
        job_id: Some("1".into()),
        job_name: Some("Mixed.gcode".into()),
        readings: Some(readings),
        ..PrinterStatus::unavailable()
    };
    (opening, stamps)
}

async fn finish(jobs: &mut Jobs, pool: &Pool, mut report: PrinterStatus) {
    report.job_state = Some("complete".into());
    jobs.observe(pool, &report).await.unwrap();
}

fn material(key: UsageKey, abrasive: bool) -> UsageEvidence {
    UsageEvidence {
        key,
        revision: Uuid::new_v4().into(),
        material: Some(Material {
            color_id: "fixture".into(),
            catalog_version: "fixture-v11".into(),
            answer: Some(Answer {
                abrasive,
                basis: Basis::Rule {
                    rule: "fixture".into(),
                },
            }),
        }),
    }
}

async fn owner(pool: &Pool) -> (Owner, MachinesWearGrant, [UsageKey; 2]) {
    let (grant, access) = bind_filament_usage();
    let feed = UsageFeed::new(pool.clone(), access);
    let page = feed.read_changes(&grant, None).await.unwrap();
    let finished: Vec<_> = page
        .changes()
        .iter()
        .filter(|row| {
            row.usage.outcome == UsageOutcome::Finished && row.usage.occupancy_observed_at.is_some()
        })
        .map(|row| &row.usage)
        .collect();
    let [a, b] = finished[..] else {
        panic!("expected two terminal facts")
    };
    let keys = [a, b].map(|row| UsageKey {
        source: page.next().history.source,
        fact: row.fact_id,
    });
    let (grant, access) = bind_wear_reader();
    (
        Owner {
            access,
            machine: a.machine_id,
            job: a.job_id,
            answer: Mutex::new(Ok(vec![])),
        },
        grant,
        keys,
    )
}

#[tokio::test]
async fn late_evidence_and_corrections_replace_the_same_job_contribution() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let nozzle = super::add_fitted(&workshop, machine, "nozzle", "Tool 1").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (opening, stamps) = observed(NozzlePath::Only, NozzlePath::Only);
    jobs.observe_with_occupancy(pool, &opening, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, opening).await;
    assert_eq!(
        super::move_part(&workshop, &nozzle, 1, super::holding())
            .await
            .status(),
        reqwest::StatusCode::NO_CONTENT,
    );

    let (owner, grant, [a, b]) = owner(pool).await;
    let example = |source: Uuid| UsageKey {
        source: source.into(),
        fact: b.fact,
    };
    let start = Utc::now() + TimeDelta::seconds(1);
    for (minutes, answer, expected) in [
        (0, Ok(vec![]), json!(null)),
        (
            2,
            Ok(vec![
                material(a, true),
                material(example(Uuid::new_v4()), true),
            ]),
            json!(1500),
        ),
        (
            4,
            Ok(vec![material(a, true), material(b, true)]),
            json!(1900),
        ),
        (65, Err(ReadError::Unavailable), json!(1900)),
        (
            67,
            Ok(vec![material(a, true), material(b, false)]),
            json!(1500),
        ),
        (
            128,
            Ok(vec![material(a, false), material(b, false)]),
            json!(0),
        ),
    ] {
        let outcome = if answer.is_ok() {
            Reconciled::Checked
        } else {
            Reconciled::Deferred
        };
        *owner.answer.lock().unwrap() = answer;
        let at: DateTime<Utc> = start + TimeDelta::minutes(minutes);
        assert_eq!(
            reconcile_one(pool, &owner, &grant, at).await.unwrap(),
            outcome,
            "{minutes}"
        );
        assert_eq!(
            reconcile_one(pool, &owner, &grant, at).await.unwrap(),
            Reconciled::Idle,
            "{minutes}"
        );
        assert_eq!(length(&workshop, &nozzle).await, expected);
    }
}

async fn length(workshop: &super::Workshop, nozzle: &str) -> serde_json::Value {
    super::detail(workshop, nozzle).await["wear"]["planned_abrasive_filament_mm"].clone()
}

#[tokio::test]
async fn late_material_evidence_does_not_rewrite_a_manual_baseline() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let part = super::add_fitted(&workshop, machine, "nozzle", "Only").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (opening, stamps) = observed(NozzlePath::Only, NozzlePath::Only);
    jobs.observe_with_occupancy(pool, &opening, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, opening).await;

    let expected = super::detail(&workshop, &part).await["wear"].clone();
    let mut corrected = expected.clone();
    corrected["planned_abrasive_filament_mm"] = json!(75);
    let response = workshop
        .request_at(
            reqwest::Method::POST,
            &format!("/parts/{part}/wear"),
            Some(json!({"kind":"correct","revision":1,"expected":expected,"totals":corrected})),
        )
        .await;
    assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);

    let (owner, grant, [a, b]) = owner(pool).await;
    *owner.answer.lock().unwrap() = Ok(vec![material(a, true), material(b, true)]);
    assert_eq!(
        reconcile_one(pool, &owner, &grant, Utc::now() + TimeDelta::seconds(1))
            .await
            .unwrap(),
        Reconciled::Checked
    );
    assert_eq!(length(&workshop, &part).await, json!(75));
    let contribution = sea_query::Query::select()
        .column("planned_abrasive_filament_mm")
        .from("printer_part_print_wear")
        .take();
    let raw: Option<i64> =
        crate::database::query_pool!(pool, contribution, query_scalar_with, fetch_one).unwrap();
    assert_eq!(raw, Some(1900));
}

#[tokio::test]
async fn a_two_nozzle_job_counts_each_abrasive_length_only_at_its_fitting() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let right = super::add_fitted(&workshop, machine, "nozzle", "nozzle:bambu:right").await;
    let left = super::add_fitted(&workshop, machine, "nozzle", "nozzle:bambu:left").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (multi, stamps) = observed(NozzlePath::BambuRight, NozzlePath::BambuLeft);
    jobs.observe_with_occupancy(pool, &multi, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, multi).await;
    let (owner, grant, [a, b]) = owner(pool).await;
    *owner.answer.lock().unwrap() = Ok(vec![material(a, true), material(b, false)]);
    let now = Utc::now() + TimeDelta::seconds(1);
    for _ in 0..2 {
        assert_eq!(
            reconcile_one(pool, &owner, &grant, now).await.unwrap(),
            Reconciled::Checked
        );
    }
    assert_eq!(
        reconcile_one(pool, &owner, &grant, now).await.unwrap(),
        Reconciled::Idle
    );
    assert_eq!(length(&workshop, &right).await, json!(1500));
    assert_eq!(length(&workshop, &left).await, json!(0));
}

#[tokio::test]
async fn an_unrouted_feed_does_not_erase_the_other_feeds_abrasive_length() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let right = super::add_fitted(&workshop, machine, "nozzle", "nozzle:bambu:right").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (mut opening, stamps) = observed(NozzlePath::BambuRight, NozzlePath::BambuLeft);
    let readings = opening.readings.as_mut().unwrap();
    let Some(NozzlePlan::Routed(mut feeds)) = readings.nozzle_plan.take() else {
        panic!("expected a routed input")
    };
    feeds.pop();
    readings.nozzle_plan = Some(NozzlePlan::PartiallyRouted(feeds));
    jobs.observe_with_occupancy(pool, &opening, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, opening).await;

    let (owner, grant, [a, b]) = owner(pool).await;
    let now = Utc::now() + TimeDelta::seconds(1);
    *owner.answer.lock().unwrap() = Ok(vec![material(a, false), material(b, true)]);
    assert_eq!(
        reconcile_one(pool, &owner, &grant, now).await.unwrap(),
        Reconciled::Checked
    );
    assert_eq!(
        length(&workshop, &right).await,
        json!(null),
        "partial evidence cannot prove zero"
    );

    *owner.answer.lock().unwrap() = Ok(vec![material(a, true), material(b, true)]);
    assert_eq!(
        reconcile_one(pool, &owner, &grant, now + TimeDelta::hours(1))
            .await
            .unwrap(),
        Reconciled::Checked
    );
    let detail = super::detail(&workshop, &right).await;
    assert_eq!(detail["wear"]["planned_abrasive_filament_mm"], json!(1500));
    assert_eq!(detail["wear"]["planned_filament_mg"], json!(null));
}

#[tokio::test]
async fn a_changed_spool_does_not_erase_length_from_a_different_stable_feed() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let part = super::add_fitted(&workshop, machine, "nozzle", "Only").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (mut changed, stamps) = observed(NozzlePath::Only, NozzlePath::Only);
    jobs.observe_with_occupancy(pool, &changed, &stamps)
        .await
        .unwrap();
    changed
        .readings
        .as_mut()
        .unwrap()
        .positions
        .as_mut()
        .unwrap()[0]
        .slot
        .loaded = false;
    finish(&mut jobs, pool, changed).await;
    let (owner, grant, [a, b]) = owner(pool).await;
    *owner.answer.lock().unwrap() = Ok(vec![material(a, true), material(b, true)]);
    assert_eq!(
        reconcile_one(pool, &owner, &grant, Utc::now() + TimeDelta::seconds(1))
            .await
            .unwrap(),
        Reconciled::Checked
    );
    assert_eq!(length(&workshop, &part).await, json!(400));
}

#[tokio::test]
async fn the_installed_worker_reconciles_closed_jobs_without_a_part_request() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    let part = super::add_fitted(&workshop, machine, "nozzle", "Only").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (opening, stamps) = observed(NozzlePath::Only, NozzlePath::Only);
    jobs.observe_with_occupancy(pool, &opening, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, opening).await;

    let catalog = tempfile::tempdir().unwrap();
    let equipment = crate::Equipment::configured(catalog.path(), "off").unwrap();
    let runtime =
        crate::startup_tests::test_runtime(pool, workshop.identity.clone(), equipment).await;
    tokio::time::timeout(Duration::from_secs(1), runtime.run_part_wear())
        .await
        .unwrap();
    let (owner, grant, [a, b]) = owner(pool).await;
    *owner.answer.lock().unwrap() = Ok(vec![material(a, false), material(b, true)]);
    let runtime = runtime.with_filament_wear(Arc::new(owner), grant);
    let worker = tokio::spawn(async move { runtime.run_part_wear().await });

    // Read the store's published result before any Parts request can influence it.
    tokio::time::timeout(Duration::from_secs(5), wait_for_length(pool, 400))
        .await
        .unwrap();
    assert_eq!(length(&workshop, &part).await, json!(400));
    pool.close().await;
    tokio::time::timeout(Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
}

async fn wait_for_length(pool: &Pool, expected: i64) {
    let select = sea_query::Query::select()
        .column("planned_abrasive_filament_mm")
        .from("printer_part_print_wear")
        .take();
    loop {
        let measured: Option<i64> =
            crate::database::query_pool!(pool, select, query_scalar_with, fetch_one).unwrap();
        if measured == Some(expected) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
