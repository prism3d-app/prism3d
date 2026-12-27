use super::*;
use common::archives::{Placement, reference};
use prism3d_contracts::observations::archives_v1::{Gap, GapReason};
use prism3d_observations::{archive::ArchiveError, capture::ArchiveStart};
use prism3d_storage::registry::CapacityEdit;

fn start(run: &DryingCapture) -> ArchiveStart<'_> {
    ArchiveStart {
        archive: id(15),
        attempt: Attempt::Drying {
            session: run.session().into(),
            place: run.place(),
        },
        start: run.range().start(),
        scopes: run.meters(),
        pre_event: None,
    }
}

struct Configured {
    w: Workshop,
    owners: Owners,
    placement: Placement,
    location: LocationId,
    recorder: Recorder,
    completed: DryingCapture,
    interrupted: DryingCapture,
}

impl Configured {
    async fn new() -> Self {
        let w = Workshop::new().await;
        let mut owners = w.open().await;
        let placement = Placement::new(owners.storage.clone());
        let location = owners
            .storage
            .register("primary", "Archives")
            .await
            .unwrap()
            .id;
        let assignment = placement
            .approve(w.identity.as_ref(), &w.admin, location)
            .await;
        owners.observations = owners
            .observations
            .with_archive_policies(placement.catalog());
        let recorder = ingest_with(&w, &owners, Some(reference(assignment))).await;
        let [a, b] = w.drain(&owners).await;
        let completed = DryingCapture::resolve(&owners.inventory, a)
            .await
            .unwrap()
            .unwrap();
        let interrupted = DryingCapture::resolve(&owners.inventory, b)
            .await
            .unwrap()
            .unwrap();
        Self {
            w,
            owners,
            placement,
            location,
            recorder,
            completed,
            interrupted,
        }
    }

    async fn quota(&self, bytes: Option<u64>) {
        let admin = self.owners.storage.admin(self.w.identity.as_ref());
        let limits = admin
            .capacity_settings(&self.w.admin, self.location)
            .await
            .unwrap();
        admin
            .edit_capacity(
                &self.w.admin,
                self.location,
                limits.revision,
                CapacityEdit::QuotaBytes(bytes),
            )
            .await
            .unwrap();
    }
}

async fn limited(f: &Configured) -> prism3d_observations::capture::Sealed {
    let run = &f.completed;
    let token = f
        .recorder
        .provision_configured(start(run))
        .await
        .unwrap()
        .unwrap();
    let sealed = f
        .recorder
        .seal(
            &token,
            Some(session(run)),
            Outcome::Succeeded,
            run.range().end(),
        )
        .await
        .unwrap()
        .unwrap();
    let plan = sealed.plan();
    assert_eq!(plan.location, f.location);
    assert_eq!(plan.expires_at, Some(at(40) + TimeDelta::days(7)));
    assert_eq!(plan.frames.len(), 1);
    assert_eq!(plan.frames[0].key.binding.series, run.meters()[0].series);
    sealed
}

#[tokio::test]
async fn only_a_verified_limited_archive_is_readable_and_its_plan_survives_policy_changes() {
    let mut f = Configured::new().await;
    let run = &f.completed;
    let sealed = limited(&f).await;
    let plan = sealed.plan();
    let archives = f
        .owners
        .observations
        .archives(f.placement.objects.as_ref(), &f.placement.grant);
    archives.prepare(plan).await.unwrap();
    f.quota(Some(1)).await;
    assert!(matches!(
        archives.stage(&sealed.chunks()[0]).await,
        Err(ArchiveError::Storage(StorageError::Capacity))
    ));
    let identity = f.w.identity.as_ref();
    let verifier = run.access(&f.owners.inventory, identity, id(15));
    let reader = archives.reader(ResourceOwner::Filament, identity, &verifier, limits());
    let request = Request {
        archive: id(15),
        series: run.meters()[0].series,
        range: run.range(),
    };
    assert_eq!(
        reader.read(&f.w.admin, request).await,
        Err(ReadError::Pending)
    );
    let settings = f.recorder.policy().settings(&f.w.admin).await.unwrap();
    let edit = prism3d_contracts::observations::capture_v1::archives::Edit {
        settings,
        archives: Some(vec![]),
    };
    f.recorder
        .apply_archives(&f.w.admin, edit, at(100))
        .await
        .unwrap();
    assert!(
        f.recorder
            .provision_configured(start(run))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        archives.selection(session(run)).await.unwrap().as_ref(),
        Some(plan)
    );
    f.quota(None).await;
    archives.stage(&sealed.chunks()[0]).await.unwrap();
    assert_eq!(
        reader.read(&f.w.admin, request).await,
        Err(ReadError::Pending)
    );
    let published = archives.finalize(id(15)).await.unwrap();
    assert_eq!(&published.plan, plan);
    assert_eq!(
        reader.read(&f.w.admin, request).await,
        Ok(Slice {
            observations: vec![observation(request.series, 10, Some(50.5))],
            session_gaps: vec![Gap {
                over: run.range(),
                reason: GapReason::Capacity
            }],
        })
    );
    assert_eq!(
        reader
            .read(
                &f.w.admin,
                Request {
                    series: run.meters()[1].series,
                    ..request
                }
            )
            .await,
        Err(ReadError::Missing)
    );
}

async fn reopened(f: &Configured) -> (Recorder, Placement) {
    let owners = f.w.open().await;
    let placement = Placement::new(owners.storage.clone());
    let owner = owners
        .observations
        .with_archive_policies(placement.catalog());
    let mut recorder = owner
        .recorder(f.w.identity.clone(), 1.try_into().unwrap())
        .await
        .unwrap();
    let run = &f.completed;
    let power = run.meters()[0];
    recorder
        .register(
            power.series,
            vec![Consumer {
                scope: power,
                requirements: vec![],
            }],
            Phase::Idle,
            at(100),
        )
        .await
        .unwrap();
    (recorder, placement)
}

#[tokio::test]
async fn an_excluded_outcome_and_a_changed_meter_cannot_produce_a_selection() {
    let mut f = Configured::new().await;
    let recorder = &mut f.recorder;
    let run = &f.completed;
    let power = run.meters()[0];
    let interrupted = &f.interrupted;
    let token = recorder
        .provision_configured(start(interrupted))
        .await
        .unwrap()
        .unwrap();
    assert!(
        recorder
            .seal(
                &token,
                Some(session(interrupted)),
                Outcome::Interrupted,
                interrupted.range().end()
            )
            .await
            .unwrap()
            .is_none()
    );
    let mut changed = power;
    changed.revision = id(500);
    for input in [
        ArchiveStart {
            scopes: &[changed],
            ..start(run)
        },
        ArchiveStart {
            scopes: &[power, power],
            ..start(run)
        },
        ArchiveStart {
            start: at(3),
            ..start(run)
        },
        ArchiveStart {
            pre_event: Some(TimeDelta::seconds(1)),
            ..start(run)
        },
    ] {
        assert!(matches!(
            recorder.provision_configured(input).await,
            Err(ArchiveError::Conflict)
        ));
    }
    let mut edit = recorder.policy().settings(&f.w.admin).await.unwrap();
    edit.configuration.assignments.clear();
    recorder.apply(&f.w.admin, edit, at(100)).await.unwrap();
    assert!(
        recorder
            .provision_configured(start(run))
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn a_saved_rule_reopens_for_the_original_meter_but_not_a_withdrawn_approval() {
    let mut f = Configured::new().await;
    let mut edit = f.recorder.policy().settings(&f.w.admin).await.unwrap();
    edit.configuration.profiles.get_mut(&id(304)).unwrap().name = "Renamed".into();
    f.recorder.apply(&f.w.admin, edit, at(99)).await.unwrap();
    let (recorder, placement) = reopened(&f).await;
    let run = &f.completed;
    let power = run.meters()[0];
    let token = recorder
        .provision_configured(start(run))
        .await
        .unwrap()
        .unwrap();
    let seal = || {
        recorder.seal(
            &token,
            Some(session(run)),
            Outcome::Succeeded,
            run.range().end(),
        )
    };
    let sealed = seal().await.unwrap().unwrap();
    assert_eq!(sealed.plan().frames.len(), 1);
    assert_eq!(sealed.plan().frames[0].key.binding.series, power.series);
    let prior = placement
        .objects
        .policy_assignment(&placement.grant, common::archives::SUBJECT)
        .await
        .unwrap()
        .unwrap();
    placement
        .objects
        .unassign_policy(&placement.grant, prior)
        .await
        .unwrap();
    assert!(matches!(
        seal().await,
        Err(ArchiveError::Storage(StorageError::Conflict))
    ));
    assert!(matches!(
        recorder.provision_configured(start(run)).await,
        Err(ArchiveError::Storage(StorageError::Conflict))
    ));
}
