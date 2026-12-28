//! A recorded projection goes to both the ordered detector and optional
//! archive capture. Only the Filament worker writes sessions.
#![cfg(any(target_os = "linux", target_os = "macos"))]

mod common;
#[path = "drying_archives/configured.rs"]
mod configured;
#[path = "drying_archives/fixture.rs"]
mod fixture;
#[path = "drying_archives/restore.rs"]
mod restore;

use std::sync::Arc;

use chrono::TimeDelta;
use filament_service::place_climate::{
    PlaceChannels, PublisherBindings,
    archives::{DryingCapture, Outcome as DryingOutcome},
};
use prism3d_contracts::{
    filament::{
        drying_v1::SessionId,
        sensor_bindings_v1::{SensorBindings, SensorSource, bind_sensor_source},
    },
    host::{
        devices_v1::{self, BindingEdit, bind_device_host},
        identity_v1::{IdentityError, bind_caller_audience},
    },
    observations::{
        archives_v1::{ArchiveAccess, ArchiveReader, ReadError, Request, Slice},
        capture_v1::{Consumer, Phase, Purpose, Sampling},
        dryer_inputs_v1::{
            DryerInput, DryerInputBinding, DryerInputWriter, DryerWriteOutcome, EnergyKwh,
            PowerReading, Watts, bind_dryer_writer,
        },
        measurements_v1::{
            Capability, Finite, Observation, Quality, Reading, Resource, ResourceOwner, Series,
            TimeRange,
        },
    },
    storage::objects_v1::{ByteRange, LocationId, StorageError, bind_owner},
};
use prism3d_observations::{
    GraphExpiry,
    archive::{Archives, Attempt, Outcome, ReadLimits, Session},
    capture::{ArchivePolicy, Receipt, Recorder},
};
use uuid::Uuid;

use fixture::{Owners, Workshop, at, id, inventory};

const TRACE: [(i64, Option<f64>); 7] = [
    (10, Some(50.5)),
    (21, Some(45.)),
    (40, Some(0.)),
    (61, Some(0.)),
    (80, Some(61.)),
    (90, Some(50.)),
    (95, None),
];

fn counter(second: i64) -> Option<f64> {
    (second != 21).then_some(if second < 40 { 1. } else { 1.25 })
}

fn input(binding: DryerInputBinding, second: i64, watts: Option<f64>) -> DryerInput {
    let power = watts.map_or(PowerReading::Unavailable, |w| {
        PowerReading::Available(Watts::try_new(w).unwrap())
    });
    let energy = counter(second).map(|value| EnergyKwh::try_new(value).unwrap());
    DryerInput::try_new(
        binding,
        id(100 + u128::try_from(second).unwrap()),
        at(second),
        power,
        energy,
    )
    .unwrap()
}

fn observation(series: Series, second: i64, watts: Option<f64>) -> Observation {
    let (base, value) = match series.capability {
        Capability::Power => (100, watts),
        Capability::Energy => (200, counter(second)),
        _ => panic!("unexpected fixture channel"),
    };
    Observation {
        id: id(base + u128::try_from(second).unwrap()),
        series,
        observed_at: at(second),
        reading: value.map_or(Reading::Unavailable, |v| Reading::Available {
            value: Finite::new(v).unwrap(),
            target: None,
            quality: Quality::Measured,
        }),
    }
}

async fn ingest(workshop: &Workshop, owners: &Owners) -> Recorder {
    ingest_with(workshop, owners, None).await
}

#[tokio::test]
async fn capture_labels_follow_current_place_assignments_not_retired_meters() {
    use prism3d_contracts::observations::capture_v1::PolicyError;

    let w = Workshop::new().await;
    let owners = w.open().await;
    let db = &owners.inventory;
    fixture::seed(db).await;
    inventory!(db, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
         values ($1,$2,'humidity',$3,$4,$5,$6,'2025-01-01T00:00:00.000000Z'),
                ($1,$7,'temperature',$3,$4,$5,$8,'2025-01-01T00:00:00.000000Z')")
        .bind(id::<Uuid>(4)).bind(id::<Uuid>(20)).bind(id::<Uuid>(6)).bind(id::<Uuid>(7))
        .bind(id::<Uuid>(21)).bind(id::<Uuid>(22)).bind(id::<Uuid>(23)).bind(id::<Uuid>(24)), execute);
    let directory = filament_service::place_climate::capture_names(
        db.clone(),
        filament_service::Mode::Standalone,
        w.identity.clone(),
    );
    let foreign = bind_caller_audience().0.issue(());
    assert_eq!(
        directory.names(&foreign).await.err(),
        Some(PolicyError::Access(IdentityError::NotAdmitted))
    );
    let rows = directory.names(&w.admin).await.unwrap();
    assert_eq!(rows.len(), 4);
    for (revision, caption) in [
        (5, "Power in watts"),
        (10, "Cumulative energy"),
        (20, "Relative humidity"),
        (23, "Temperature"),
    ] {
        let row = rows
            .iter()
            .find(|row| row.scope.revision == id(revision))
            .unwrap();
        assert_eq!(row.scope.resource, Resource::Place(id(4)));
        assert_eq!(row.target.as_deref(), Some("Box"));
        assert_eq!(row.reading.as_deref(), Some(caption));
        assert_eq!(row.device, None);
    }
    inventory!(
        db,
        sqlx::query(
            "update place_channels set retired_at='2025-01-01T00:00:05.000000Z' where role <> 'power'"
        ),
        execute
    );
    inventory!(
        db,
        sqlx::query("update places set name='Sunlu dryer' where code='DRY'"),
        execute
    );
    let rows = directory.names(&w.admin).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].scope.revision, id(5));
    assert_eq!(rows[0].target.as_deref(), Some("Sunlu dryer"));
    owners.close_inventory().await;
    assert_eq!(
        directory.names(&w.admin).await.err(),
        Some(PolicyError::Unavailable)
    );
    let reopened = w.open().await;
    let directory = filament_service::place_climate::capture_names(
        reopened.inventory,
        filament_service::Mode::Bundled,
        w.identity.clone(),
    );
    assert_eq!(
        directory.names(&w.admin).await.unwrap()[0]
            .target
            .as_deref(),
        Some("Sunlu dryer")
    );
}

async fn ingest_with(
    workshop: &Workshop,
    owners: &Owners,
    policy: Option<prism3d_contracts::storage::objects_v1::policies::PolicyRef>,
) -> Recorder {
    fixture::seed(&owners.inventory).await;
    let owner = &owners.observations;
    owner.activate(id(6), None, id(7)).await.unwrap();
    let (source, access) = bind_sensor_source(SensorSource {
        id: id(6),
        generation: id(7),
    });
    let publisher = PublisherBindings::new(owners.inventory.clone(), access, fixture::detector());
    let before = publisher.current(&source).await.unwrap();
    let scope = before.dryers()[0];
    let (producer, access) = bind_dryer_writer(&source);
    let writer = owner.dryer_writer(access);
    let mut recorder = owner
        .recorder(workshop.identity.clone(), 1.try_into().unwrap())
        .await
        .unwrap();
    let mut edit = recorder.policy().settings(&workshop.admin).await.unwrap();
    for purpose in [Purpose::Archive, Purpose::History] {
        edit.configuration
            .workshop
            .insert((Phase::Idle, purpose), Sampling::Full);
    }
    recorder.apply(&workshop.admin, edit, at(2)).await.unwrap();
    let mut streams = Vec::new();
    for &channel in before.channels() {
        let consumer = Consumer {
            scope: channel,
            requirements: vec![],
        };
        let grant = recorder
            .register(channel.series, vec![consumer], Phase::Idle, at(3))
            .await
            .unwrap();
        streams.push((channel.series, grant));
    }
    if let Some(policy) = policy {
        let settings = recorder.policy().settings(&workshop.admin).await.unwrap();
        let power = before
            .channels()
            .iter()
            .find(|scope| scope.series.capability == Capability::Power)
            .unwrap();
        let edit =
            common::archives::configure(settings, *power, policy, vec![Outcome::Succeeded], 1);
        recorder
            .apply_archives(&workshop.admin, edit, at(4))
            .await
            .unwrap();
    }
    for (second, watts) in TRACE {
        let input = input(scope.binding(), second, watts);
        let held = publisher.hold_unchanged(&source, &before).await.unwrap();
        let grant = producer.issue(&held, scope).unwrap();
        assert_eq!(
            writer.submit(&grant, &held, input).await,
            Ok(DryerWriteOutcome::Committed)
        );
        for (series, producer) in &streams {
            assert_eq!(
                recorder
                    .submit(producer, observation(*series, second, watts))
                    .await,
                Ok(Receipt::Committed)
            );
        }
    }
    recorder
}

fn session(run: &DryingCapture) -> Session {
    Session::drying(run.session().into(), run.place())
}

async fn publish(
    recorder: &Recorder,
    archives: &Archives<'_>,
    location: LocationId,
    run: &DryingCapture,
    archive: Uuid,
) {
    let attempt = Attempt::Drying {
        session: run.session().into(),
        place: run.place(),
    };
    let policy = ArchivePolicy {
        location,
        outcomes: [Outcome::Succeeded, Outcome::Interrupted].into(),
        pre_event: None,
        retention: None,
        max_records: 128.try_into().unwrap(),
    };
    let token = recorder
        .provision(archive, attempt, run.range().start(), run.meters(), policy)
        .unwrap();
    let outcome = match run.outcome() {
        DryingOutcome::Succeeded => Outcome::Succeeded,
        DryingOutcome::Interrupted => Outcome::Interrupted,
    };
    let sealed = recorder
        .seal(&token, Some(session(run)), outcome, run.range().end())
        .await
        .unwrap()
        .unwrap();
    archives.prepare(sealed.plan()).await.unwrap();
    for chunk in sealed.chunks() {
        archives.stage(chunk).await.unwrap();
    }
    let published = archives.finalize(archive).await.unwrap();
    assert_eq!(&published.plan, sealed.plan());
}

fn limits() -> ReadLimits {
    ReadLimits {
        decoded_bytes: 1_048_576.try_into().unwrap(),
        timeout_ms: 10_000.try_into().unwrap(),
    }
}

fn check_completed(completed: &DryingCapture, session: SessionId) {
    assert_eq!(completed.session(), session);
    assert_eq!(completed.place(), id(4));
    assert_eq!(completed.range(), TimeRange::new(at(10), at(40)).unwrap());
    assert_eq!(completed.outcome(), DryingOutcome::Succeeded);
    assert_eq!(completed.meters()[0].revision, id(5));
    assert_eq!(completed.meters()[1].revision, id(10));
}

async fn record(workshop: &Workshop) -> [SessionId; 2] {
    let owners = workshop.open().await;
    let recorder = ingest(workshop, &owners).await;
    let ids = workshop.drain(&owners).await;
    let location = owners
        .storage
        .register("primary", "Archives")
        .await
        .unwrap()
        .id;
    let (grant, access) = bind_owner(id(14));
    let port = owners.storage.objects(access);
    let archives = owners.observations.archives(&port, &grant);
    let completed = DryingCapture::resolve(&owners.inventory, ids[0])
        .await
        .unwrap()
        .unwrap();
    check_completed(&completed, ids[0]);
    publish(&recorder, &archives, location, &completed, id(15)).await;
    let interrupted = DryingCapture::resolve(&owners.inventory, ids[1])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        interrupted.range(),
        TimeRange::new(at(80), at(90) + TimeDelta::nanoseconds(1)).unwrap()
    );
    assert_eq!(interrupted.outcome(), DryingOutcome::Interrupted);
    publish(&recorder, &archives, location, &interrupted, id(16)).await;
    for meter in completed.meters() {
        owners
            .observations
            .expire_graph((*meter).into(), GraphExpiry::Clear)
            .await
            .unwrap();
    }
    owners.close_inventory().await;
    ids
}

#[tokio::test]
async fn the_journal_reopens_only_the_verified_session_after_pruning_and_restart() {
    let workshop = Workshop::new().await;
    let ids = record(&workshop).await;
    let owners = workshop.open().await;
    rebind_energy(&workshop, &owners).await;
    let (grant, access) = bind_owner(id(14));
    let port = owners.storage.objects(access);
    let archives = owners.observations.archives(&port, &grant);
    for (session_id, expected_id, other_id, trace) in [
        (ids[0], 15, 16, &TRACE[..2]),
        (ids[1], 16, 15, &TRACE[4..6]),
    ] {
        let run = DryingCapture::resolve(&owners.inventory, session_id)
            .await
            .unwrap()
            .unwrap();
        let plan = archives.selection(session(&run)).await.unwrap().unwrap();
        let archive = plan.frames[0].key.archive.into();
        assert_eq!(archive, id(expected_id));
        let identity = workshop.identity.as_ref();
        let verifier = run.access(&owners.inventory, identity, archive);
        let reader = archives.reader(ResourceOwner::Filament, identity, &verifier, limits());
        for meter in run.meters() {
            let request = Request {
                archive,
                series: meter.series,
                range: run.range(),
            };
            let observations = trace
                .iter()
                .map(|&(t, w)| observation(meter.series, t, w))
                .collect();
            assert_eq!(
                reader.read(&workshop.admin, request).await,
                Ok(Slice {
                    observations,
                    session_gaps: vec![]
                })
            );
            let wrong = Request {
                archive: id(other_id),
                ..request
            };
            assert_eq!(
                reader.read(&workshop.admin, wrong).await,
                Err(ReadError::Access(IdentityError::Forbidden))
            );
            // Even a miswired trusted registration cannot cross the owner journal.
            let other = run.access(&owners.inventory, identity, wrong.archive);
            let miswired = archives.reader(ResourceOwner::Filament, identity, &other, limits());
            assert_eq!(
                miswired.read(&workshop.admin, wrong).await,
                Err(ReadError::Missing)
            );
        }
    }
}

#[tokio::test]
async fn expiry_keeps_the_recorded_session_and_the_next_runs_pending_measurements() {
    let workshop = Workshop::new().await;
    let owners = workshop.open().await;
    let recorder = ingest(&workshop, &owners).await;
    let [first, next] = workshop.drain(&owners).await;
    let location = owners
        .storage
        .register("primary", "Archives")
        .await
        .unwrap()
        .id;
    let (grant, access) = bind_owner(id(14));
    let port = owners.storage.objects(access);
    let archives = owners.observations.archives(&port, &grant);
    let completed = DryingCapture::resolve(&owners.inventory, first)
        .await
        .unwrap()
        .unwrap();
    publish(&recorder, &archives, location, &completed, id(15)).await;
    let objects = archives.published(id(15)).await.unwrap().objects;
    archives.expire(id(15)).await.unwrap();
    check_expired(&workshop, &owners, &archives, &completed).await;
    assert_eq!(objects.len(), 2);
    for reference in objects {
        let range = ByteRange {
            offset: 0,
            length: reference.content.bytes,
        };
        assert_eq!(
            port.open_range(&grant, reference, range).await.err(),
            Some(StorageError::Missing)
        );
    }

    // The second run has no frames yet. It must still seal from its own
    // committed observations, even though it used the exact same series.
    let interrupted = DryingCapture::resolve(&owners.inventory, next)
        .await
        .unwrap()
        .unwrap();
    publish(&recorder, &archives, location, &interrupted, id(16)).await;
    let identity = workshop.identity.as_ref();
    let verifier = interrupted.access(&owners.inventory, identity, id(16));
    let reader = archives.reader(ResourceOwner::Filament, identity, &verifier, limits());
    let pending = Request {
        archive: id(16),
        range: interrupted.range(),
        series: completed.meters()[0].series,
    };
    let slice = reader.read(&workshop.admin, pending).await.unwrap();
    assert_eq!(
        slice.observations,
        [
            observation(pending.series, 80, Some(61.)),
            observation(pending.series, 90, Some(50.)),
        ]
    );
}

async fn check_expired(
    workshop: &Workshop,
    owners: &Owners,
    archives: &Archives<'_>,
    completed: &DryingCapture,
) {
    let identity = workshop.identity.as_ref();
    let verifier = completed.access(&owners.inventory, identity, id(15));
    let reader = archives.reader(ResourceOwner::Filament, identity, &verifier, limits());
    let request = Request {
        archive: id(15),
        series: completed.meters()[0].series,
        range: completed.range(),
    };
    assert_eq!(
        reader.read(&workshop.admin, request).await,
        Err(ReadError::Expired)
    );
    assert_eq!(
        DryingCapture::resolve(&owners.inventory, completed.session())
            .await
            .unwrap()
            .as_ref(),
        Some(completed)
    );
}

#[tokio::test]
async fn a_later_assignment_cannot_take_over_history_or_extend_a_session() {
    let workshop = Workshop::new().await;
    let owners = workshop.open().await;
    ingest(&workshop, &owners).await;
    let [id1, _] = workshop.drain(&owners).await;
    let db = &owners.inventory;
    let run = DryingCapture::resolve(db, id1).await.unwrap().unwrap();
    let identity = workshop.identity.as_ref();
    let access = run.access(db, identity, id(15));
    let request = Request {
        archive: id(15),
        series: run.meters()[1].series,
        range: run.range(),
    };
    let caller = &workshop.admin;
    let original = access.authorize(caller, request).await.unwrap();
    assert_eq!(original.binding.revision, id(10));
    let foreign = bind_caller_audience().0.issue(());
    assert_eq!(
        access.authorize(&foreign, request).await,
        Err(IdentityError::NotAdmitted)
    );
    for range in [
        TimeRange::new(at(10) - TimeDelta::nanoseconds(1), at(21)),
        TimeRange::new(at(21), at(40) + TimeDelta::nanoseconds(1)),
    ] {
        assert_eq!(
            access
                .authorize(
                    caller,
                    Request {
                        range: range.unwrap(),
                        ..request
                    }
                )
                .await,
            Err(IdentityError::Forbidden)
        );
    }
    rebind_energy(&workshop, &owners).await;
    assert_eq!(
        access.authorize(caller, request).await,
        Err(IdentityError::Forbidden)
    );
    let historical = DryingCapture::resolve(db, id1).await.unwrap().unwrap();
    let checked = historical.access(db, identity, id(15));
    assert_eq!(checked.authorize(caller, request).await, Ok(original));
    let replacement = Series {
        device: id(18),
        ..request.series
    };
    assert_eq!(
        checked
            .authorize(
                caller,
                Request {
                    series: replacement,
                    ..request
                }
            )
            .await,
        Err(IdentityError::Forbidden)
    );
    sqlx::query("update profiles set suspended=true")
        .execute(&workshop.host_db.pool)
        .await
        .unwrap();
    assert_eq!(
        checked.authorize(caller, request).await,
        Err(IdentityError::NotAdmitted)
    );
}

async fn rebind_energy(workshop: &Workshop, owners: &Owners) {
    let channels = Arc::new(PlaceChannels::new(
        owners.inventory.clone(),
        filament_service::Mode::Bundled,
    ));
    let host = Arc::new(workshop.identity.home_assistant_devices(id(7)));
    let (grant, devices) = bind_device_host(ResourceOwner::Filament, host, channels.clone());
    let edit = BindingEdit {
        resource: Resource::Place(id(4)),
        capability: devices_v1::Capability::Energy,
        expected: Some(id(10)),
        selection: None,
    };
    let change = channels
        .edit(&devices, &grant, &workshop.admin, edit)
        .await
        .unwrap();
    assert_eq!(change.closed.unwrap().revision, id(10));
    inventory!(&owners.inventory, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
         select place_id,$1,role,source_id,generation,$2,channel_id,retired_at from place_channels where role='energy'")
        .bind(id::<Uuid>(17)).bind(id::<Uuid>(18)), execute);
}

#[tokio::test]
async fn ambiguous_or_incomplete_meter_history_cannot_select_an_archive() {
    let workshop = Workshop::new().await;
    let owners = workshop.open().await;
    ingest(&workshop, &owners).await;
    let [completed, interrupted] = workshop.drain(&owners).await;
    let db = &owners.inventory;
    let resolve = |session| DryingCapture::resolve(db, session);
    assert_eq!(resolve(id(22)).await.unwrap(), None);
    let run = resolve(completed).await.unwrap().unwrap();
    let access = run.access(db, workshop.identity.as_ref(), id(15));
    let request = Request {
        archive: id(15),
        series: run.meters()[0].series,
        range: run.range(),
    };
    inventory!(db, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at,retired_at)
         select place_id,$1,role,source_id,generation,device_id,channel_id,assigned_at,'2025-01-01T00:00:15.000000Z'
         from place_channels where role='energy'").bind(id::<Uuid>(20)), execute);
    assert_eq!(resolve(completed).await.unwrap(), None);
    assert_eq!(
        access.authorize(&workshop.admin, request).await,
        Err(IdentityError::Forbidden)
    );
    inventory!(
        db,
        sqlx::query("delete from place_channels where retired_at is not null"),
        execute
    );
    inventory!(
        db,
        sqlx::query("update place_channels set generation=$1 where role='energy'")
            .bind(id::<Uuid>(23)),
        execute
    );
    assert_eq!(resolve(completed).await.unwrap(), None);
    inventory!(db, sqlx::query("update place_channels set generation=$1,assigned_at='2025-01-01T00:00:20.000000Z' where role='energy'")
        .bind(id::<Uuid>(7)), execute);
    assert_eq!(resolve(completed).await.unwrap(), None);
    inventory!(
        db,
        sqlx::query("delete from place_channels where role='energy'"),
        execute
    );
    assert_eq!(
        resolve(completed).await.unwrap(),
        None,
        "counter result without its assignment"
    );
    let prefix = resolve(interrupted).await.unwrap().unwrap();
    assert_eq!(prefix.meters(), &run.meters()[..1]);
    verify_power_revision(&owners, interrupted, prefix).await;
    owners.close_inventory().await;
    assert_eq!(
        access.authorize(&workshop.admin, request).await,
        Err(IdentityError::Unavailable)
    );
}

async fn verify_power_revision(owners: &Owners, interrupted: SessionId, prefix: DryingCapture) {
    let db = &owners.inventory;
    let resolve = |session| DryingCapture::resolve(db, session);
    inventory!(
        db,
        sqlx::query("update place_channels set revision=$1 where role='power'")
            .bind(id::<Uuid>(21)),
        execute
    );
    assert_eq!(resolve(interrupted).await.unwrap(), None);
    inventory!(
        db,
        sqlx::query("update place_channels set revision=$1 where role='power'").bind(id::<Uuid>(5)),
        execute
    );
    assert_eq!(resolve(interrupted).await.unwrap(), Some(prefix));
}

#[tokio::test]
async fn overlapping_or_corrected_sessions_do_not_authorize_the_same_evidence() {
    let workshop = Workshop::new().await;
    let owners = workshop.open().await;
    ingest(&workshop, &owners).await;
    let [_, interrupted] = workshop.drain(&owners).await;
    let db = &owners.inventory;
    let resolve = |session| DryingCapture::resolve(db, session);
    inventory!(
        db,
        sqlx::query(
            "update dryer_sessions set last_reading='2025-01-01T00:01:21.000000Z' where ended_at is not null"
        ),
        execute
    );
    assert_eq!(resolve(interrupted).await.unwrap(), None);
    inventory!(
        db,
        sqlx::query("delete from dryer_sessions where ended_at is not null"),
        execute
    );
    inventory!(
        db,
        sqlx::query("update dryer_sessions set last_reading='2025-01-01T00:01:31.000000Z'"),
        execute
    );
    assert_eq!(
        resolve(interrupted).await.unwrap(),
        None,
        "disagreeing timestamp witnesses"
    );
    inventory!(
        db,
        sqlx::query("update dryer_sessions set last_reading='2025-01-01T00:01:30.000000Z'"),
        execute
    );
    assert_eq!(
        resolve(interrupted).await.unwrap().unwrap().session(),
        interrupted
    );
    inventory!(
        db,
        sqlx::query("update dryer_sessions set corrected=true"),
        execute
    );
    assert_eq!(resolve(interrupted).await.unwrap(), None);
}
