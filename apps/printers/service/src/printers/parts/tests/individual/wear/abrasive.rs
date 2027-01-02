use std::{future::Future, pin::Pin, sync::Mutex};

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
    readings.details.job_duration_bound = true;
    let feeds = [feed(path, "ams:0", 8000), feed(second_path, "ams:1", 2000)];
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
        print_duration: Some(0.0),
        readings: Some(readings),
        ..PrinterStatus::unavailable()
    };
    (opening, stamps)
}

async fn finish(jobs: &mut Jobs, pool: &Pool, mut report: PrinterStatus) {
    report.job_state = Some("complete".into());
    report.print_duration = Some(25.0);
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
        .filter(|row| row.usage.outcome == UsageOutcome::Finished)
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
            json!(null),
        ),
        (
            4,
            Ok(vec![material(a, true), material(b, true)]),
            json!(25_000),
        ),
        (65, Err(ReadError::Unavailable), json!(25_000)),
        (
            67,
            Ok(vec![material(a, true), material(b, false)]),
            json!(null),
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
        assert_eq!(
            super::detail(&workshop, &nozzle).await["wear"]["abrasive_ms"],
            expected
        );
    }
}

#[tokio::test]
async fn never_schedule_unsplit_multi_nozzle_time_or_a_replaced_spool() {
    let workshop = super::workshop().await;
    let machine = super::printer(&workshop).await;
    super::add_fitted(&workshop, machine, "nozzle", "nozzle:bambu:right").await;
    super::add_fitted(&workshop, machine, "nozzle", "nozzle:bambu:left").await;
    let pool = &workshop._db.pool;
    let mut jobs = Jobs::new(machine);
    let (multi, stamps) = observed(NozzlePath::BambuRight, NozzlePath::BambuLeft);
    jobs.observe_with_occupancy(pool, &multi, &stamps)
        .await
        .unwrap();
    finish(&mut jobs, pool, multi).await;
    let (owner, grant, _) = owner(pool).await;
    assert_eq!(
        reconcile_one(pool, &owner, &grant, Utc::now())
            .await
            .unwrap(),
        Reconciled::Idle
    );

    let (mut changed, stamps) = observed(NozzlePath::BambuRight, NozzlePath::BambuRight);
    changed.job_id = Some("2".into());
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
    assert_eq!(
        reconcile_one(pool, &owner, &grant, Utc::now())
            .await
            .unwrap(),
        Reconciled::Idle
    );
}
