use super::*;
use prism3d_contracts::machines::{
    dispatch_v1::MachineBinding,
    print_records_v1::{RecordedPrint, RecordingThreshold},
};
use prism3d_contracts::storage::objects_v1::{
    self as storage, ByteStream, ManagedObjects, ObjectRef, Operation, OwnerGrant, StorageError,
    WriteId, WriteRequest, WriteStatus, bind_owner,
};
use prism3d_observations::archive::{
    ArchiveError, Archives, Chunk, ChunkKey, Gap, GapReason, Outcome, Plan, Published, Session,
};
use std::{collections::HashMap, io::Read, sync::Mutex};

#[path = "archives/expiry.rs"]
mod expiry;
#[path = "archives/placement.rs"]
mod placement;
#[path = "archives/reads.rs"]
mod reads;

fn at(seconds: i64) -> chrono::DateTime<chrono::Utc> {
    DateTime::from_timestamp(seconds, 0).unwrap()
}

fn chunk(n: u32) -> Chunk {
    frame(Uuid::from_u128(10), n)
}

fn frame(archive: Uuid, n: u32) -> Chunk {
    let key = ChunkKey {
        archive,
        ordinal: n,
        binding: BindingScope {
            resource: Resource::Place(Uuid::from_u128(11).into()),
            ..machine()
        }
        .into(),
        range: TimeRange::new(at(100), at(200)).unwrap(),
    };
    Chunk::encode(
        key,
        &[Observation {
            id: Uuid::from_u128(20 + u128::from(n)).into(),
            observed_at: at(110 + i64::from(n)),
            series: series(),
            reading: Reading::Unavailable,
        }],
    )
    .unwrap()
}

fn plan() -> Plan {
    Plan {
        session: Session::drying(Uuid::from_u128(12), Uuid::from_u128(11).into()),
        outcome: Outcome::Interrupted,
        expires_at: None,
        location: Uuid::from_u128(13).into(),
        frames: vec![chunk(0).frame(), chunk(1).frame()],
        gaps: vec![Gap {
            over: TimeRange::new(at(120), at(200)).unwrap(),
            reason: GapReason::Disabled,
        }],
    }
}

pub(super) fn scheduled(id: Uuid, due: Option<DateTime<chrono::Utc>>) -> Plan {
    Plan {
        session: Session::drying(id, Uuid::from_u128(11).into()),
        expires_at: due,
        frames: vec![frame(id, 0).frame(), frame(id, 1).frame()],
        ..plan()
    }
}

async fn inventory(owner: &Observations) -> Vec<ObjectRef> {
    let dir = private_directory();
    let peer = participant(owner, &dir);
    let grant = peer.grant(point(), OwnerAction::Capture);
    peer.port.capture(&grant, point()).await.unwrap().objects
}

pub(super) async fn link(db: &Observations) -> (Objects, Published) {
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(&objects, &grant);
    archives.prepare(&plan()).await.unwrap();
    archives.stage(&chunk(0)).await.unwrap();
    archives.stage(&chunk(1)).await.unwrap();
    let saved = archives.finalize(Uuid::from_u128(10)).await.unwrap();
    (objects, saved)
}

pub(super) async fn expire(db: &Observations, objects: &Objects) {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    db.archives(objects, &grant)
        .expire(Uuid::from_u128(10))
        .await
        .unwrap();
    assert!(inventory(db).await.is_empty());
}

pub(super) async fn restored(db: &Observations, expected: Published) {
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let saved = db
        .archives(&objects, &grant)
        .published(Uuid::from_u128(10))
        .await
        .unwrap();
    assert_eq!(saved, expected);
    assert_eq!(saved.plan, plan());
}

#[tokio::test]
async fn a_divergent_owner_or_lost_journal_cannot_resume_publication() {
    let root = test_support::postgres().await;
    let db = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(&objects, &grant);
    archives.prepare(&plan()).await.unwrap();
    sqlx::query("delete from observation_owner")
        .execute(&root.pool)
        .await
        .unwrap();
    assert!(matches!(
        archives.stage(&chunk(0)).await,
        Err(ArchiveError::Diverged)
    ));
    sqlx::query("drop table observation_owner")
        .execute(&root.pool)
        .await
        .unwrap();
    assert!(matches!(
        archives.stage(&chunk(0)).await,
        Err(ArchiveError::Database(_))
    ));
    assert!(objects.0.lock().unwrap().writes.is_empty());
}

#[tokio::test]
async fn a_multi_page_cut_does_not_skip_or_duplicate_sessions() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let db = Observations::sqlite(&path, point().history).await.unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(&objects, &grant);
    let mut expected = Vec::new();
    for n in 1..=17 {
        let id = Uuid::from_u128(n);
        let chunk = frame(id, 0);
        let mut selected = plan();
        selected.session = Session::drying(id, Uuid::from_u128(11).into());
        selected.frames = vec![chunk.frame()];
        archives.prepare(&selected).await.unwrap();
        archives.stage(&chunk).await.unwrap();
        expected.extend(archives.finalize(id).await.unwrap().objects);
    }
    assert_eq!(inventory(&db).await, expected);
}

#[tokio::test]
async fn damaged_inventory_denies_capture_and_release() {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    for statement in [
        "update observation_archives set objects = '[]'",
        "update observation_archives set kind = 'print'",
    ] {
        let root = test_support::postgres().await;
        let db = Observations::postgres(&root.url, point().history)
            .await
            .unwrap();
        let (objects, saved) = link(&db).await;
        assert_eq!(inventory(&db).await, saved.objects);
        sqlx::query(statement).execute(&root.pool).await.unwrap();
        let dir = private_directory();
        let peer = participant(&db, &dir);
        let capture = peer.grant(point(), OwnerAction::Capture);
        assert_eq!(
            peer.port.capture(&capture, point()).await,
            Err(SnapshotError::Diverged)
        );
        let expired = db
            .archives(&objects, &grant)
            .expire(Uuid::from_u128(10))
            .await;
        assert!(matches!(expired, Err(ArchiveError::Invalid)));
        assert!(objects.0.lock().unwrap().released.is_empty());
    }
}

#[tokio::test]
async fn print_association_requires_the_qualified_machine_and_consistent_outcome() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let db = Observations::sqlite(&path, point().history).await.unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(&objects, &grant);
    let mut selected = plan();
    let record = RecordedPrint {
        print: Uuid::from_u128(120).into(),
        target: MachineBinding {
            machine: Uuid::from_u128(14).into(),
            revision: Uuid::from_u128(121).into(),
        },
        recorded_at: at(150),
        threshold: RecordingThreshold::Completion,
    };
    selected.session = Session::print(record);
    selected.outcome = Outcome::Succeeded;
    assert!(matches!(
        archives.prepare(&selected).await,
        Err(ArchiveError::Invalid)
    ));
    for frame in &mut selected.frames {
        frame.key.binding = machine().into();
    }
    selected.outcome = Outcome::Failed;
    assert!(matches!(
        archives.prepare(&selected).await,
        Err(ArchiveError::Invalid)
    ));
    selected.session = Session::print(RecordedPrint {
        threshold: RecordingThreshold::FirstFlow,
        ..record
    });
    invalid_frames(&archives, selected.clone()).await;
    archives.prepare(&selected).await.unwrap();
    let mut conflicting = selected.clone();
    conflicting.session = Session::print(RecordedPrint {
        threshold: RecordingThreshold::Acceptance,
        ..record
    });
    assert!(matches!(
        archives.selection(conflicting.session).await,
        Err(ArchiveError::Conflict)
    ));
    assert!(matches!(
        archives.prepare(&conflicting).await,
        Err(ArchiveError::Conflict)
    ));
    assert!(objects.0.lock().unwrap().writes.is_empty());
}

async fn invalid_frames(archives: &Archives<'_>, mut selected: Plan) {
    selected.frames.reverse();
    assert!(matches!(
        archives.prepare(&selected).await,
        Err(ArchiveError::Invalid)
    ));
    selected.frames.reverse();
    selected.location = Uuid::nil().into();
    assert!(matches!(
        archives.prepare(&selected).await,
        Err(ArchiveError::Invalid)
    ));
}

#[derive(Default)]
pub(super) struct Objects(Mutex<State>);

impl Objects {
    pub(super) fn releases(&self) -> Vec<storage::ReleaseRequest> {
        self.0.lock().unwrap().releases.clone()
    }
}

#[derive(Default)]
struct State {
    writes: HashMap<WriteId, (WriteRequest, WriteStatus)>,
    data: HashMap<WriteId, Vec<u8>>,
    released: HashMap<storage::ReleaseId, ObjectRef>,
    releases: Vec<storage::ReleaseRequest>,
    fault: Option<Fault>,
    opens: Vec<ObjectRef>,
    pause: Option<std::sync::Arc<reads::Pause>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Fault {
    Capacity,
    Verify,
    Staging,
    AbandonReply,
    StatusUnavailable,
    WrongPublication,
    PublishReply,
    Damaged,
    Short,
    Extra,
    ReleaseReply,
    LostReplyFor(ObjectRef),
}

struct Bytes(std::io::Cursor<Vec<u8>>);
impl ByteStream for Bytes {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            let n = buffer.len().min(17);
            Ok(self.0.read(&mut buffer[..n]).unwrap())
        })
    }
}

async fn collect(input: &mut dyn ByteStream) -> Result<Vec<u8>, StorageError> {
    let mut bytes = vec![];
    let mut buffer = [0; 31];
    loop {
        let n = input.read(&mut buffer).await?;
        if n == 0 {
            return Ok(bytes);
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
}

impl ManagedObjects for Objects {
    fn reserve<'a>(
        &'a self,
        _: &'a OwnerGrant,
        request: WriteRequest,
    ) -> Operation<'a, WriteStatus> {
        Box::pin(async move {
            let mut db = self.0.lock().unwrap();
            if db.fault == Some(Fault::Capacity) {
                return Err(StorageError::Capacity);
            }
            let saved = db
                .writes
                .entry(request.id)
                .or_insert((request, WriteStatus::Reserved));
            assert_eq!(saved.0, request);
            Ok(saved.1)
        })
    }

    fn stage<'a>(
        &'a self,
        _: &'a OwnerGrant,
        id: WriteId,
        input: &'a mut dyn ByteStream,
    ) -> Operation<'a, ()> {
        Box::pin(async move {
            let bytes = collect(input).await?;
            let mut db = self.0.lock().unwrap();
            assert!(db.data.insert(id, bytes).is_none());
            db.writes.get_mut(&id).unwrap().1 = WriteStatus::Staged;
            Ok(())
        })
    }

    fn verify<'a>(&'a self, _: &'a OwnerGrant, id: WriteId) -> Operation<'a, ()> {
        Box::pin(async move {
            let mut db = self.0.lock().unwrap();
            if db.fault == Some(Fault::Verify) {
                return Err(StorageError::Unavailable);
            }
            db.writes.get_mut(&id).unwrap().1 = WriteStatus::Verified;
            Ok(())
        })
    }

    fn publish<'a>(&'a self, _: &'a OwnerGrant, id: WriteId) -> Operation<'a, ObjectRef> {
        Box::pin(async move {
            let mut db = self.0.lock().unwrap();
            let (request, status) = db.writes.get_mut(&id).unwrap();
            assert_eq!(*status, WriteStatus::Verified);
            let reference = ObjectRef {
                object: Uuid::new_v4().into(),
                content: request.content,
            };
            *status = WriteStatus::Published(reference);
            if db.fault == Some(Fault::PublishReply) {
                return Err(StorageError::Uncertain);
            }
            Ok(reference)
        })
    }

    fn write_status<'a>(&'a self, _: &'a OwnerGrant, id: WriteId) -> Operation<'a, WriteStatus> {
        Box::pin(async move {
            let db = self.0.lock().unwrap();
            if matches!(db.fault, Some(Fault::Staging | Fault::AbandonReply)) {
                return Err(StorageError::Uncertain);
            }
            if db.fault == Some(Fault::StatusUnavailable) {
                return Err(StorageError::Unavailable);
            }
            let status = db.writes.get(&id).ok_or(StorageError::Missing)?.1;
            if let (Some(Fault::WrongPublication), WriteStatus::Published(mut reference)) =
                (db.fault, status)
            {
                reference.content.bytes += 1;
                return Ok(WriteStatus::Published(reference));
            }
            Ok(status)
        })
    }

    fn abandon<'a>(&'a self, _: &'a OwnerGrant, id: WriteId) -> Operation<'a, ()> {
        Box::pin(async move {
            let mut db = self.0.lock().unwrap();
            let (_, status) = db.writes.get_mut(&id).unwrap();
            assert!(!matches!(status, WriteStatus::Published(_)));
            *status = WriteStatus::Abandoned;
            if db.fault == Some(Fault::AbandonReply) {
                return Err(StorageError::Uncertain);
            }
            Ok(())
        })
    }

    fn open_range<'a>(
        &'a self,
        _: &'a OwnerGrant,
        reference: ObjectRef,
        range: storage::ByteRange,
    ) -> Operation<'a, Box<dyn ByteStream>> {
        Box::pin(async move {
            let pause = {
                let mut db = self.0.lock().unwrap();
                db.opens.push(reference);
                db.pause.take()
            };
            if let Some(pause) = pause {
                pause.wait().await;
            }
            let db = self.0.lock().unwrap();
            assert_eq!((range.offset, range.length), (0, reference.content.bytes));
            let id = db
                .writes
                .iter()
                .find(|(_, w)| w.1 == WriteStatus::Published(reference))
                .unwrap()
                .0;
            let mut bytes = db.data[id].clone();
            match db.fault {
                Some(Fault::Short) => {
                    bytes.pop();
                }
                Some(Fault::Extra) => bytes.push(0),
                Some(Fault::Damaged) => bytes[0] ^= 1,
                _ => {}
            }
            Ok(Box::new(Bytes(std::io::Cursor::new(bytes))) as Box<dyn ByteStream>)
        })
    }

    fn release<'a>(
        &'a self,
        _: &'a OwnerGrant,
        request: storage::ReleaseRequest,
    ) -> Operation<'a, ()> {
        Box::pin(async move {
            let mut db = self.0.lock().unwrap();
            db.releases.push(request);
            let saved = db.released.entry(request.id).or_insert(request.reference);
            assert_eq!(*saved, request.reference);
            if db.fault == Some(Fault::ReleaseReply)
                || db.fault == Some(Fault::LostReplyFor(request.reference))
            {
                return Err(StorageError::Uncertain);
            }
            Ok(())
        })
    }
}

async fn reject_retargeting(archives: &Archives<'_>) {
    let plan = plan();
    assert_eq!(archives.selection(plan.session).await.unwrap(), None);
    archives.prepare(&plan).await.unwrap();
    let mut different = plan.clone();
    different.gaps.clear();
    assert!(matches!(
        archives.prepare(&different).await,
        Err(ArchiveError::Conflict)
    ));
    for frame in &mut different.frames {
        frame.key.archive = Uuid::from_u128(999);
    }
    assert!(matches!(
        archives.prepare(&different).await,
        Err(ArchiveError::Conflict)
    ));
    assert!(matches!(
        archives.stage(&chunk(2)).await,
        Err(ArchiveError::Conflict)
    ));
}

async fn refuse_incomplete(archives: &Archives<'_>, objects: &Objects, id: Uuid) {
    objects.0.lock().unwrap().fault = Some(Fault::Capacity);
    assert!(matches!(
        archives.stage(&chunk(0)).await,
        Err(ArchiveError::Storage(StorageError::Capacity))
    ));
    objects.0.lock().unwrap().fault = Some(Fault::Verify);
    assert!(matches!(
        archives.stage(&chunk(0)).await,
        Err(ArchiveError::Storage(StorageError::Unavailable))
    ));
    assert!(matches!(
        archives.finalize(id).await,
        Err(ArchiveError::Pending)
    ));
    assert!(matches!(
        archives.expire(id).await,
        Err(ArchiveError::Pending)
    ));
    objects.0.lock().unwrap().fault = None;
}

#[tokio::test]
async fn maintenance_requires_exact_write_evidence() {
    let root = tempfile::tempdir().unwrap();
    let mut db = Observations::sqlite(&root.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    publish(&db, &objects).await;
    let id = Uuid::from_u128(10);
    objects.0.lock().unwrap().fault = Some(Fault::StatusUnavailable);
    let unavailable = db.recover_archive_stage(&objects, &grant, &chunk(0)).await;
    assert!(matches!(
        unavailable,
        Err(ArchiveError::Storage(StorageError::Unavailable))
    ));
    let unavailable = db.discard_archive(&objects, &grant, id).await;
    assert!(matches!(
        unavailable,
        Err(ArchiveError::Storage(StorageError::Unavailable))
    ));
    objects.0.lock().unwrap().fault = Some(Fault::WrongPublication);
    let conflict = db.discard_archive(&objects, &grant, id).await;
    assert!(matches!(conflict, Err(ArchiveError::Conflict)));
    assert!(objects.0.lock().unwrap().released.is_empty());
}

#[tokio::test]
async fn closing_a_partial_publication_reconciles_both_sides_of_the_lost_reply() {
    let root = test_support::postgres().await;
    let mut db = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    publish(&db, &objects).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let id = Uuid::from_u128(10);
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    assert!(matches!(
        db.discard_archive(&objects, &grant, id).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    drop(db);
    let mut db = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    assert!(matches!(
        db.archives(&objects, &grant).finalize(id).await,
        Err(ArchiveError::Expired)
    ));
    objects.0.lock().unwrap().fault = None;
    db.discard_archive(&objects, &grant, id).await.unwrap();
    db.discard_archive(&objects, &grant, id).await.unwrap();
    assert!(inventory(&db).await.is_empty());
    let state = objects.0.lock().unwrap();
    assert_eq!(state.released.len(), 1);
    assert_eq!(
        state
            .writes
            .values()
            .filter(|w| w.1 == WriteStatus::Abandoned)
            .count(),
        1
    );
    let reference = state.released.values().next().unwrap();
    assert_eq!(reference.content, chunk(0).content());
}

#[tokio::test]
async fn replacement_requires_a_confirmed_fence_and_cannot_change_the_plan() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let mut db = Observations::sqlite(&path, point().history).await.unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let id = Uuid::from_u128(10);
    db.archives(&objects, &grant)
        .prepare(&plan())
        .await
        .unwrap();
    db.recover_archive_stage(&objects, &grant, &chunk(0))
        .await
        .unwrap();
    objects.0.lock().unwrap().fault = Some(Fault::AbandonReply);
    assert!(matches!(
        db.recover_archive_stage(&objects, &grant, &chunk(0)).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert_eq!(objects.0.lock().unwrap().writes.len(), 1);
    drop(db);
    let mut db = Observations::sqlite(&path, point().history).await.unwrap();
    objects.0.lock().unwrap().fault = None;
    db.recover_archive_stage(&objects, &grant, &chunk(0))
        .await
        .unwrap();
    db.archives(&objects, &grant)
        .stage(&chunk(1))
        .await
        .unwrap();
    objects.0.lock().unwrap().fault = Some(Fault::Staging);
    db.recover_archive_stage(&objects, &grant, &chunk(1))
        .await
        .unwrap();
    objects.0.lock().unwrap().fault = None;
    let published = db.archives(&objects, &grant).finalize(id).await.unwrap();
    assert_eq!(published.plan, plan());
    assert!(matches!(
        db.discard_archive(&objects, &grant, id).await,
        Err(ArchiveError::Conflict)
    ));
    assert_eq!(inventory(&db).await, published.objects);
}

async fn publish(db: &Observations, objects: &Objects) {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(objects, &grant);
    let id = Uuid::from_u128(10);
    reject_retargeting(&archives).await;
    refuse_incomplete(&archives, objects, id).await;
    archives.stage(&chunk(0)).await.unwrap();
    archives.stage(&chunk(1)).await.unwrap();
    objects.0.lock().unwrap().fault = Some(Fault::PublishReply);
    assert!(matches!(
        archives.finalize(id).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    assert!(matches!(
        archives.read(id, 0).await,
        Err(ArchiveError::Pending)
    ));
    assert!(inventory(db).await.is_empty());
}

async fn recover(db: &Observations, objects: &Objects) {
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archives = db.archives(objects, &grant);
    let selection = archives.selection(plan().session).await.unwrap().unwrap();
    assert_eq!(selection, plan());
    let id = selection.frames[0].key.archive;
    archives.prepare(&plan()).await.unwrap();
    archives.stage(&chunk(0)).await.unwrap();
    archives.stage(&chunk(1)).await.unwrap();
    reject_damaged_frames(db, &archives, objects, id).await;
    let saved = check_publication(db, &archives, id).await;
    objects.0.lock().unwrap().fault = Some(Fault::ReleaseReply);
    assert!(matches!(
        archives.expire(id).await,
        Err(ArchiveError::Storage(StorageError::Uncertain))
    ));
    check_tombstone(db, &archives, id).await;
    objects.0.lock().unwrap().fault = None;
    archives.expire(id).await.unwrap();
    let db = objects.0.lock().unwrap();
    assert_eq!(db.released.len(), 2);
    for reference in saved.objects {
        assert!(db.released.values().any(|released| *released == reference));
    }
}

async fn reject_damaged_frames(
    db: &Observations,
    archives: &Archives<'_>,
    objects: &Objects,
    id: Uuid,
) {
    for fault in [Fault::Short, Fault::Extra, Fault::Damaged] {
        objects.0.lock().unwrap().fault = Some(fault);
        assert!(matches!(
            archives.finalize(id).await,
            Err(ArchiveError::Chunk(_))
        ));
        assert!(inventory(db).await.is_empty());
    }
    objects.0.lock().unwrap().fault = None;
}

async fn check_publication(db: &Observations, archives: &Archives<'_>, id: Uuid) -> Published {
    let saved = archives.finalize(id).await.unwrap();
    assert_eq!(saved.plan, plan());
    assert_eq!(saved.objects.len(), 2);
    assert_eq!(archives.finalize(id).await.unwrap(), saved);
    assert_eq!(archives.published(id).await.unwrap(), saved);
    assert_eq!(inventory(db).await, saved.objects);
    assert_eq!(archives.read(id, 1).await.unwrap()[0].observed_at, at(111));
    assert!(matches!(
        archives.read(id, 2).await,
        Err(ArchiveError::Invalid)
    ));
    saved
}

async fn check_tombstone(db: &Observations, archives: &Archives<'_>, id: Uuid) {
    assert!(matches!(
        archives.selection(plan().session).await,
        Err(ArchiveError::Expired)
    ));
    assert!(matches!(
        archives.read(id, 0).await,
        Err(ArchiveError::Expired)
    ));
    assert!(matches!(
        archives.finalize(id).await,
        Err(ArchiveError::Expired)
    ));
    assert!(matches!(
        archives.prepare(&plan()).await,
        Err(ArchiveError::Conflict)
    ));
    assert!(inventory(db).await.is_empty());
}

#[tokio::test]
async fn sqlite_session_survives_restart_and_retries() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("owner.db");
    let open = || Observations::sqlite(&path, point().history);
    let db = open().await.unwrap();
    let objects = Objects::default();
    publish(&db, &objects).await;
    drop(db);
    recover(&open().await.unwrap(), &objects).await;
}

#[tokio::test]
async fn postgres_session_survives_restart_and_retries() {
    let root = test_support::postgres().await;
    let open = || Observations::postgres(&root.url, point().history);
    let db = open().await.unwrap();
    let objects = Objects::default();
    publish(&db, &objects).await;
    drop(db);
    recover(&open().await.unwrap(), &objects).await;
}
