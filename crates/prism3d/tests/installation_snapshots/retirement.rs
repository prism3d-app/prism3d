use std::time::{Duration, UNIX_EPOCH};

use prism3d::custody::Decision;
use prism3d_contracts::host::identity_v1::{
    Action, Admission, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError, ProfileId,
    bind_caller_audience,
};
use prism3d_contracts::storage::objects_v1::{
    ByteRange, LocationId, ReleaseRequest, StorageError, bind_owner,
};
use prism3d_observations::archive::ArchiveError;
use prism3d_storage::registry::{
    PlacementPolicy, PolicySubject, ReclaimTarget, TierReclaimTarget, TierRetirement,
    TierTransition, TierTrigger, TransferRequest, TransferStatus,
};

use super::*;
use workshop::Catalog;

// The ordinary Admin can configure a policy and inspect charges. It never
// gets an installation grant or permission to decide that a file is unused.
pub(super) struct Admin(CallerAudience, Action);

impl Identity for Admin {
    fn admit<'a>(
        &'a self,
        _: &'a Caller,
        _: AdmissionTarget,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>> {
        Box::pin(async { Err(IdentityError::Forbidden) })
    }

    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        action: Action,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>> {
        Box::pin(async move {
            assert_eq!(action, self.1);
            Ok(Admission::Profile(*self.0.evidence(caller)?))
        })
    }
}

pub(super) fn admin() -> (Admin, Caller) {
    for_action(Action::Administer)
}

pub(super) fn for_action(action: Action) -> (Admin, Caller) {
    let (issuer, audience) = bind_caller_audience();
    (
        Admin(audience, action),
        issuer.issue(ProfileId::from(Uuid::new_v4())),
    )
}

pub(super) async fn charge(w: &Workshop, location: LocationId) -> u64 {
    let (identity, caller) = admin();
    w.installation
        .storage()
        .admin(&identity)
        .capacity(&caller, location)
        .await
        .unwrap()
        .charged_bytes
}

pub(super) async fn prepare_transfer(w: &Workshop) -> (TransferRequest, LocationId) {
    let storage = w.installation.storage();
    let pin = w.archive.pin;
    let destination = storage.register("archive", "Cold").await.unwrap().id;
    let (identity, caller) = admin();
    let age = Duration::from_secs(60);
    let policy = PlacementPolicy {
        initial: pin.location,
        transition: Some(TierTransition {
            destination,
            trigger: TierTrigger::Age(age),
        }),
    };
    let saved = storage
        .admin(&identity)
        .save_policy(&caller, None, "Archive", policy)
        .await
        .unwrap();
    let (grant, access) = bind_owner(pin.version.owner);
    let objects = storage.objects(access);
    let assignment = objects
        .assign_policy(&grant, PolicySubject(Uuid::new_v4()), None, saved.version)
        .await
        .unwrap();
    let permit = w
        .archive
        .authorize_transfer(pin.version.reference)
        .await
        .unwrap();
    let request = TransferRequest {
        id: Uuid::new_v4().into(),
        assignment,
        reference: permit.reference(),
        finalized_at: UNIX_EPOCH,
    };
    assert_eq!(
        objects
            .reserve_transfer(&grant, request, UNIX_EPOCH + age)
            .await,
        Ok(Some(TransferStatus::Reserved))
    );
    (request, destination)
}

pub(super) async fn target(w: &Workshop) -> ReclaimTarget {
    let pin = w.archive.pin;
    ReclaimTarget {
        lineage: w
            .installation
            .storage()
            .installation()
            .await
            .unwrap()
            .lineage,
        owner: pin.version.owner,
        location: pin.location,
        write: Uuid::new_v5(&Uuid::from_u128(14), &0_u32.to_be_bytes()).into(),
        release: ReleaseRequest {
            id: Uuid::from(pin.version.reference.object).into(),
            reference: pin.version.reference,
        },
    }
}

#[tokio::test]
async fn a_transfer_in_progress_keeps_its_source_even_with_a_matching_release() {
    let w = Workshop::new().await;
    let _client = w.connect();
    let (request, destination) = prepare_transfer(&w).await;
    let storage = w.installation.storage();
    let original = target(&w).await;
    let (grant, access) = bind_owner(original.owner);
    let objects = storage.objects(access);
    w.supervisor.record.write().await.decision = Some((
        original.release.reference.object,
        point().history,
        Decision::Released(original),
    ));
    let remove = || objects.reclaim_local(&grant, original.release);
    assert_eq!(remove().await, Err(StorageError::Uncertain));
    w.archive.unlink(storage).await;
    assert!(matches!(
        w.archive.authorize_transfer(request.reference).await,
        Err(ArchiveError::Expired)
    ));
    assert_eq!(remove().await, Err(StorageError::Uncertain));
    assert_eq!(charge(&w, original.location).await, 4096);
    assert_eq!(charge(&w, destination).await, 4096);
}

#[tokio::test]
async fn a_competing_permit_prevents_copying_a_live_archive() {
    let w = Workshop::new().await;
    let _client = w.connect();
    let (request, _) = prepare_transfer(&w).await;
    let storage = w.installation.storage();
    let (grant, access) = bind_owner(w.archive.pin.version.owner);
    let objects = storage.objects(access);
    let permit = w
        .archive
        .authorize_transfer(request.reference)
        .await
        .unwrap();
    assert!(matches!(
        w.archive.copy_transfer(storage, request).await,
        Err(ArchiveError::Conflict)
    ));
    assert_eq!(
        objects.transfer_status(&grant, request).await,
        Ok(TransferStatus::Reserved)
    );
    drop(permit);
    w.archive.copy_transfer(storage, request).await.unwrap();
    assert_eq!(
        objects.transfer_status(&grant, request).await,
        Ok(TransferStatus::Verified)
    );
}

#[tokio::test]
async fn a_competing_permit_prevents_switching_a_verified_copy() {
    let w = Workshop::new().await;
    let _client = w.connect();
    let (request, _) = prepare_transfer(&w).await;
    let storage = w.installation.storage();
    let (grant, access) = bind_owner(w.archive.pin.version.owner);
    let objects = storage.objects(access);
    w.archive.copy_transfer(storage, request).await.unwrap();
    let permit = w
        .archive
        .authorize_transfer(request.reference)
        .await
        .unwrap();
    assert!(matches!(
        w.archive.switch_transfer(storage, request).await,
        Err(ArchiveError::Conflict)
    ));
    assert_eq!(
        objects.transfer_status(&grant, request).await,
        Ok(TransferStatus::Verified)
    );
    drop(permit);
    w.archive.switch_transfer(storage, request).await.unwrap();
    assert_eq!(
        objects.transfer_status(&grant, request).await,
        Ok(TransferStatus::Switched)
    );
}

async fn verified_target(
    w: &Workshop,
    original: ReclaimTarget,
    part: TierRetirement,
) -> TierReclaimTarget {
    let (request, destination) = prepare_transfer(w).await;
    w.archive
        .copy_transfer(w.installation.storage(), request)
        .await
        .unwrap();
    let path = w.files.path().join("archive");
    let backing = path
        .read_dir()
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .find_map(|name| {
            name.to_str()?
                .strip_prefix(".prism3d-stage-")?
                .parse::<Uuid>()
                .ok()
        })
        .unwrap()
        .into();
    TierReclaimTarget {
        lineage: original.lineage,
        owner: original.owner,
        request,
        source_write: original.write,
        source: original.location,
        destination,
        backing,
        part,
    }
}

#[tokio::test]
async fn source_and_final_backing_require_separate_decisions_and_refund_each_charge_once() {
    use TierRetirement::{Backing, Source};
    let w = Workshop::new().await;
    let _client = w.connect();
    let storage = w.installation.storage();
    let original = target(&w).await;
    let target = verified_target(&w, original, Source).await;
    let TierReclaimTarget {
        request,
        destination,
        backing,
        ..
    } = target;
    let (grant, access) = bind_owner(original.owner);
    let objects = storage.objects(access);
    let retire = |part| objects.reclaim_tier_local(&grant, request, part);
    let select = async |physical, decision| {
        w.supervisor.record.write().await.decision = Some((physical, point().history, decision));
    };
    assert_eq!(retire(Source).await, Err(StorageError::Conflict));
    let reader = objects
        .open_range(
            &grant,
            request.reference,
            ByteRange {
                offset: 0,
                length: 1,
            },
        )
        .await
        .unwrap();
    w.archive.switch_transfer(storage, request).await.unwrap();
    // An admitted ordinary reader can outlive the release ports. Rebinding
    // must not lose the file lock or make the switch a removal decision.
    drop(_client);
    let _restarted = w.connect();
    assert_eq!(charge(&w, original.location).await, 4096);
    assert_eq!(charge(&w, destination).await, 4096);
    assert_eq!(retire(Source).await, Err(StorageError::Uncertain));
    select(request.reference.object, Decision::Released(original)).await;
    assert_eq!(retire(Source).await, Err(StorageError::Uncertain));
    select(request.reference.object, Decision::Retired(target)).await;
    assert_eq!(retire(Source).await, Err(StorageError::Unavailable));
    drop(reader);
    retire(Source).await.unwrap();
    retire(Source).await.unwrap();
    assert_eq!(charge(&w, original.location).await, 0);
    w.archive.check_live(storage).await;
    let part = Backing(original.release.id);
    assert_eq!(retire(part).await, Err(StorageError::Conflict));
    w.archive.unlink(storage).await;
    assert_eq!(retire(part).await, Err(StorageError::Uncertain));
    select(
        backing,
        Decision::Retired(TierReclaimTarget { part, ..target }),
    )
    .await;
    retire(part).await.unwrap();
    retire(part).await.unwrap();
    assert_eq!(charge(&w, destination).await, 0);
}

impl Catalog {
    async fn interrupt_credit(&self) {
        match self {
            Self::Sqlite(pool) => sqlx::query(
                "create trigger stop_credit before update of charged_bytes on storage_locations
                 begin select raise(ignore); end",
            )
            .execute(pool)
            .await
            .unwrap()
            .rows_affected(),
            Self::Postgres(pool) => sqlx::raw_sql(
                "create or replace function skip_credit() returns trigger language plpgsql as $$
                 begin return null; end; $$;
                 create trigger stop_credit before update of charged_bytes on storage_locations
                 for each row execute function skip_credit();",
            )
            .execute(pool)
            .await
            .unwrap()
            .rows_affected(),
        };
    }

    async fn resume_credit(&self) {
        match self {
            Self::Sqlite(pool) => sqlx::query("drop trigger stop_credit")
                .execute(pool)
                .await
                .unwrap()
                .rows_affected(),
            Self::Postgres(pool) => sqlx::query("drop trigger stop_credit on storage_locations")
                .execute(pool)
                .await
                .unwrap()
                .rows_affected(),
        };
    }
}

async fn retire(w: &Workshop, target: TierReclaimTarget) -> Result<(), StorageError> {
    let (grant, access) = bind_owner(target.owner);
    w.installation
        .storage()
        .objects(access)
        .reclaim_tier_local(&grant, target.request, target.part)
        .await
}

#[tokio::test]
async fn expiry_before_switch_preserves_the_original_pin_and_its_reader_across_restart() {
    let mut w = Workshop::new().await;
    let client = w.connect();
    let original = target(&w).await;
    let part = TierRetirement::UnswitchedSource(original.release.id);
    let transfer = verified_target(&w, original, part).await;
    let storage = w.installation.storage();
    let (manifest, ()) = cut_before(&w, &client, point(), w.archive.unlink(storage)).await;
    assert_eq!(manifest.objects().collect::<Vec<_>>(), [w.archive.pin]);
    assert!(matches!(
        w.archive.switch_transfer(storage, transfer.request).await,
        Err(ArchiveError::Expired)
    ));
    drop(client);
    w.restart_storage().await;
    let client = w.connect();
    let (grant, access) = bind_owner(original.owner);
    let objects = w.installation.storage().objects(access);
    assert_eq!(
        objects.switch_transfer(&grant, transfer.request).await,
        Err(StorageError::Missing)
    );
    assert_eq!(
        objects.transfer_status(&grant, transfer.request).await,
        Ok(TransferStatus::Verified)
    );
    let object = transfer.request.reference.object;
    let decide = async |decision| {
        w.supervisor.record.write().await.decision = Some((object, point().history, decision));
    };
    decide(Decision::Retired(transfer)).await;
    assert_eq!(retire(&w, transfer).await, Err(StorageError::Uncertain));
    let reader = client.open(Artifact::Object(w.archive.pin)).await.unwrap();
    let release = client.grant(HandoffAction::Release);
    client.port.release(&release, point()).await.unwrap();
    assert_eq!(retire(&w, transfer).await, Err(StorageError::Unavailable));
    w.archive.check(&copy(reader).await);
    decide(Decision::Released(original)).await;
    assert_eq!(retire(&w, transfer).await, Err(StorageError::Uncertain));
    decide(Decision::Retired(TierReclaimTarget {
        backing: Uuid::new_v4().into(),
        ..transfer
    }))
    .await;
    assert_eq!(retire(&w, transfer).await, Err(StorageError::Uncertain));
    assert_eq!(charge(&w, transfer.source).await, 4096);
    assert_eq!(charge(&w, transfer.destination).await, 4096);
    decide(Decision::Retired(transfer)).await;
    let writer = w.installation.writer(point().history).await.unwrap();
    assert_eq!(retire(&w, transfer).await, Err(StorageError::Conflict));
    drop(writer);
    retire(&w, transfer).await.unwrap();
    assert_eq!(charge(&w, transfer.source).await, 0);
    assert_eq!(charge(&w, transfer.destination).await, 4096);
}

#[tokio::test]
async fn each_unswitched_unlink_needs_fresh_evidence_to_finish_interrupted_credit() {
    let mut w = Workshop::new().await;
    let mut client = w.connect();
    let original = target(&w).await;
    let part = TierRetirement::UnswitchedSource(original.release.id);
    let source = verified_target(&w, original, part).await;
    let candidate = TierReclaimTarget {
        part: TierRetirement::Candidate(original.release.id),
        ..source
    };
    w.archive.unlink(w.installation.storage()).await;
    for (target, object, location, directory) in [
        (
            source,
            original.release.reference.object,
            source.source,
            "objects",
        ),
        (
            candidate,
            candidate.backing,
            candidate.destination,
            "archive",
        ),
    ] {
        let file = w
            .files
            .path()
            .join(directory)
            .join(format!(".prism3d-stage-{}", Uuid::from(object)));
        assert_eq!(
            tokio::fs::read(&file).await.unwrap(),
            w.archive.chunk.bytes()
        );
        assert_eq!(retire(&w, target).await, Err(StorageError::Uncertain));
        let decision = Decision::Retired(target);
        w.supervisor.record.write().await.decision = Some((object, point().history, decision));
        w.catalog.interrupt_credit().await;
        assert_eq!(retire(&w, target).await, Err(StorageError::Uncertain));
        assert!(!tokio::fs::try_exists(&file).await.unwrap());
        assert_eq!(charge(&w, location).await, 4096);
        drop(client);
        w.catalog.resume_credit().await;
        w.restart_storage().await;
        client = w.connect();
        let mut stale = point().history;
        stale.timeline = Uuid::new_v4().into();
        w.supervisor.record.write().await.decision = Some((object, stale, decision));
        assert_eq!(retire(&w, target).await, Err(StorageError::Uncertain));
        assert_eq!(charge(&w, location).await, 4096);
        w.supervisor.record.write().await.decision = Some((object, point().history, decision));
        retire(&w, target).await.unwrap();
        retire(&w, target).await.unwrap();
        assert_eq!(charge(&w, location).await, 0);
    }
    let (grant, access) = bind_owner(original.owner);
    let objects = w.installation.storage().objects(access);
    objects.release(&grant, original.release).await.unwrap();
    assert_eq!(
        objects.transfer_status(&grant, source.request).await,
        Ok(TransferStatus::Verified)
    );
    assert_eq!(
        objects.publish(&grant, source.request.id).await,
        Err(StorageError::Conflict)
    );
}

#[tokio::test]
async fn interrupted_credit_needs_fresh_custody_even_when_the_file_is_already_gone() {
    let w = Workshop::new().await;
    let client = w.connect();
    let target = target(&w).await;
    let registry = w.installation.storage();
    w.archive.unlink(registry).await;
    let (grant, access) = bind_owner(target.owner);
    let objects = registry.objects(access);
    let remove = || objects.reclaim_local(&grant, target.release);
    w.catalog.interrupt_credit().await;
    let decision = Decision::Released(target);
    w.supervisor.record.write().await.decision =
        Some((target.release.reference.object, point().history, decision));
    assert_eq!(remove().await, Err(StorageError::Uncertain));
    assert_eq!(charge(&w, target.location).await, 4096);
    drop(client);
    w.catalog.resume_credit().await;
    let _restarted = w.connect();
    let mut old = point().history;
    old.timeline = Uuid::new_v4().into();
    w.supervisor.record.write().await.decision =
        Some((target.release.reference.object, old, decision));
    assert_eq!(remove().await, Err(StorageError::Uncertain));
    assert_eq!(charge(&w, target.location).await, 4096);
    w.supervisor.record.write().await.decision =
        Some((target.release.reference.object, point().history, decision));
    remove().await.unwrap();
    remove().await.unwrap();
    assert_eq!(charge(&w, target.location).await, 0);
}
