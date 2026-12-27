//! Real Observations inventory and Storage publication. Pause the handoff,
//! not the owner's database or its inventory query.
use std::path::Path;
use std::sync::Arc;

use chrono::DateTime;
use prism3d_contracts::host::identity_v1::{Action, Caller, IdentityError};
use prism3d_contracts::machines::{
    dispatch_v1::MachineBinding,
    print_records_v1::{RecordedPrint, RecordingThreshold},
};
use prism3d_contracts::observations::{
    archives_v1::{ArchiveAccess, ArchiveReader, RecordedSession, Request, Scope},
    capture_v1::{Consumer, Phase, Purpose, Sampling},
    measurements_v1::{
        BindingScope, Capability, Finite, HistoryReader, Observation, Quality, ReadPurpose,
        Reading, Resource, ResourceOwner, Series, TimeRange, bind_reader,
    },
};
use prism3d_contracts::snapshots_v1::{
    Grant, ManagedVersion, ObjectPin, Operation, OwnerCapture, OwnerImage, OwnerScope,
    SnapshotBytes, SnapshotKey, SnapshotOwner,
};
use prism3d_contracts::storage::objects_v1::{self as objects, bind_owner};
use prism3d_host::snapshots::{HostImage, Participant};
use prism3d_observations::{
    GraphBinding, GraphExpiry, Observations,
    archive::{
        ArchiveError, Archives, Attempt, Chunk, ChunkKey, Outcome, ReadLimits, Session,
        TransferPermit,
    },
    capture::{ArchivePolicy, Sealed},
};
use prism3d_storage::registry::{LocalRegistry, TransferRequest};
use tokio::sync::Notify;
use uuid::Uuid;

use super::{
    retirement::{admin, for_action},
    workshop::point,
};

#[path = "observations/boundaries.rs"]
mod boundaries;
#[path = "observations/interrupted.rs"]
mod interrupted;

fn capture() -> (ChunkKey, [Observation; 3]) {
    let at = |s| DateTime::from_timestamp(s, 123_456_789).unwrap();
    let series = Series {
        source: Uuid::from_u128(10).into(),
        generation: Uuid::from_u128(11).into(),
        device: Uuid::from_u128(12).into(),
        channel: Uuid::from_u128(13).into(),
        capability: Capability::Temperature,
    };
    let key = ChunkKey {
        archive: Uuid::from_u128(14),
        ordinal: 0,
        binding: GraphBinding {
            series,
            resource: Resource::Machine(Uuid::from_u128(15).into()),
            revision: Uuid::from_u128(16).into(),
        },
        range: TimeRange::new(at(0), at(600)).unwrap(),
    };
    let available = Reading::Available {
        value: Finite::new(201.25).unwrap(),
        target: Finite::new(210.0),
        quality: Quality::Measured,
    };
    let rows = [(0, available), (2, Reading::Unavailable), (242, available)].map(|(s, reading)| {
        Observation {
            series,
            id: Uuid::from_u128(s + 1).into(),
            observed_at: at(i64::try_from(s).unwrap()),
            reading,
        }
    });
    (key, rows)
}

fn record() -> RecordedPrint {
    RecordedPrint {
        print: Uuid::from_u128(17).into(),
        target: MachineBinding {
            machine: Uuid::from_u128(15).into(),
            revision: Uuid::from_u128(18).into(),
        },
        threshold: RecordingThreshold::FirstFlow,
        recorded_at: capture().1[2].observed_at,
    }
}

struct PrintAccess;

fn print_binding(key: ChunkKey) -> BindingScope {
    BindingScope {
        resource: key.binding.resource,
        revision: key.binding.revision,
        series: key.binding.series,
        from: key.range.start(),
        until: None,
    }
}

impl ArchiveAccess for PrintAccess {
    fn authorize<'a>(
        &'a self,
        _: &'a Caller,
        _: Request,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<Scope, IdentityError>> + Send + 'a>> {
        Box::pin(async {
            let (key, _) = capture();
            Ok(Scope {
                archive: key.archive.into(),
                session: RecordedSession::Print(record()),
                binding: BindingScope {
                    until: Some(key.range.end()),
                    ..print_binding(key)
                },
            })
        })
    }
}

async fn check_authorized(archives: &Archives<'_>) {
    let (identity, caller) = for_action(Action::ViewWorkshop);
    let limits = ReadLimits {
        decoded_bytes: 1_048_576.try_into().unwrap(),
        timeout_ms: 10_000.try_into().unwrap(),
    };
    let reader = archives.reader(ResourceOwner::Machines, &identity, &PrintAccess, limits);
    let (key, rows) = capture();
    let request = Request {
        archive: key.archive.into(),
        series: key.binding.series,
        range: key.range,
    };
    let slice = reader.read(&caller, request).await.unwrap();
    assert_eq!(slice.observations, rows);
    assert!(slice.session_gaps.is_empty());
}

async fn select(owner: &Observations, location: objects::LocationId) -> Sealed {
    let (key, rows) = capture();
    let s = key.binding.series;
    let start = key.range.start();
    owner.activate(s.source, None, s.generation).await.unwrap();
    let (identity, caller) = admin();
    let mut recorder = owner
        .recorder(Arc::new(identity), 2.try_into().unwrap())
        .await
        .unwrap();
    let mut edit = recorder.policy().settings(&caller).await.unwrap();
    for phase in [Phase::Preparation, Phase::Print] {
        for purpose in [Purpose::History, Purpose::Archive] {
            edit.configuration
                .workshop
                .insert((phase, purpose), Sampling::Full);
        }
    }
    recorder.apply(&caller, edit, start).await.unwrap();
    let scope = print_binding(key);
    let consumer = Consumer {
        scope,
        requirements: vec![],
    };
    let producer = recorder
        .register(s, vec![consumer], Phase::Preparation, start)
        .await
        .unwrap();
    let record = record();
    let policy = ArchivePolicy {
        location,
        outcomes: [Outcome::Failed].into(),
        pre_event: None,
        retention: Some(chrono::TimeDelta::minutes(1)),
        max_records: 3.try_into().unwrap(),
    };
    let attempt = Attempt::Print {
        job: record.print,
        target: record.target,
    };
    let token = recorder
        .provision(key.archive, attempt, start, &[scope], policy)
        .unwrap();
    recorder.submit(&producer, rows[0]).await.unwrap();
    recorder
        .transition(&producer, s, Phase::Print, rows[1].observed_at)
        .await
        .unwrap();
    recorder.submit(&producer, rows[1]).await.unwrap();
    recorder.submit(&producer, rows[2]).await.unwrap();
    recorder
        .seal(
            &token,
            Some(Session::print(record)),
            Outcome::Failed,
            key.range.end(),
        )
        .await
        .unwrap()
        .unwrap()
}

pub(super) struct Archive {
    pub(super) pin: ObjectPin,
    pub(super) chunk: Chunk,
    pub(super) entered: Notify,
    pub(super) resume: Notify,
    owner: Observations,
}

impl Archive {
    pub(super) async fn authorize_transfer(
        &self,
        reference: objects::ObjectRef,
    ) -> Result<TransferPermit<'_>, ArchiveError> {
        let key = self.chunk.frame().key;
        self.owner
            .authorize_transfer(key.archive, key.ordinal, reference)
            .await
    }

    pub(super) async fn copy_transfer(
        &self,
        storage: &LocalRegistry,
        request: TransferRequest,
    ) -> Result<(), ArchiveError> {
        let (grant, access) = bind_owner(self.pin.version.owner);
        let _permit = self.authorize_transfer(request.reference).await?;
        storage
            .objects(access)
            .copy_transfer(&grant, request)
            .await?;
        Ok(())
    }

    pub(super) async fn switch_transfer(
        &self,
        storage: &LocalRegistry,
        request: TransferRequest,
    ) -> Result<(), ArchiveError> {
        let (grant, access) = bind_owner(self.pin.version.owner);
        let _permit = self.authorize_transfer(request.reference).await?;
        storage
            .objects(access)
            .switch_transfer(&grant, request)
            .await?;
        Ok(())
    }

    pub(super) fn check(&self, bytes: &[u8]) {
        assert_eq!(bytes, self.chunk.bytes());
        let (key, rows) = capture();
        let content = self.pin.version.reference.content;
        assert_eq!(Chunk::decode(key, content, bytes).unwrap(), rows);
    }

    pub(super) async fn check_live(&self, storage: &LocalRegistry) {
        let version = self.pin.version;
        let (grant, access) = bind_owner(version.owner);
        let port = storage.objects(access);
        let archive = self.owner.archives(&port, &grant);
        check_authorized(&archive).await;
        let range = objects::ByteRange {
            offset: 0,
            length: version.reference.content.bytes,
        };
        let mut reader = port
            .open_range(&grant, version.reference, range)
            .await
            .unwrap();
        let mut bytes = vec![0; self.chunk.bytes().len()];
        let mut read = 0;
        while read < bytes.len() {
            let n = reader.read(&mut bytes[read..]).await.unwrap();
            assert_ne!(n, 0, "truncated live archive");
            read += n;
        }
        assert_eq!(reader.read(&mut [0]).await, Ok(0));
        self.check(&bytes);
    }

    pub(super) async fn publish(
        storage: &LocalRegistry,
        root: &Path,
        server: Option<&str>,
    ) -> Self {
        let owner = Uuid::from_u128(3).into();
        let location = storage.register("primary", "Archives").await.unwrap().id;
        let (grant, access) = bind_owner(owner);
        let port = storage.objects(access);
        let (key, _) = capture();
        let path = root.join("observations.sqlite");
        let open = || async {
            match server {
                Some(url) => Observations::postgres(url, point().history).await.unwrap(),
                None => Observations::sqlite(&path, point().history).await.unwrap(),
            }
        };
        let observations = open().await;
        let archives = observations.archives(&port, &grant);
        let sealed = select(&observations, location).await;
        let (plan, chunks) = sealed.into_parts();
        assert!(plan.gaps.is_empty());
        let [chunk] = chunks
            .try_into()
            .unwrap_or_else(|_| panic!("expected one selected chunk"));
        assert_eq!(chunk.frame().key, key);
        archives.prepare(&plan).await.unwrap();
        archives.stage(&chunk).await.unwrap();
        let linked = archives.finalize(key.archive).await.unwrap();
        drop(observations);
        let observations = open().await;
        let archives = observations.archives(&port, &grant);
        assert_eq!(archives.published(key.archive).await.unwrap(), linked);
        assert_eq!(linked.plan, plan);
        let [reference] = linked.objects.try_into().unwrap();
        Self {
            chunk,
            pin: ObjectPin {
                version: ManagedVersion { owner, reference },
                location,
            },
            entered: Notify::new(),
            resume: Notify::new(),
            owner: observations,
        }
    }

    pub(super) async fn prune(&self, storage: &LocalRegistry) {
        let (key, rows) = capture();
        let (issuer, access) = bind_reader(ResourceOwner::Machines);
        let history = self.owner.reader(access);
        let read = issuer
            .issue(print_binding(key), ReadPurpose::History)
            .unwrap();
        assert_eq!(
            history.latest(&read).await.unwrap().observation,
            Some(rows[2])
        );
        self.owner
            .expire_graph(key.binding, GraphExpiry::Clear)
            .await
            .unwrap();
        assert_eq!(history.latest(&read).await.unwrap().observation, None);
        let (grant, access) = bind_owner(self.pin.version.owner);
        let port = storage.objects(access);
        check_authorized(&self.owner.archives(&port, &grant)).await;
    }

    pub(super) fn participant(self: &Arc<Self>, config: HostImage) -> Participant {
        let mut peer = self.owner.snapshot(config);
        peer.port = Arc::new(Pause {
            archive: self.clone(),
            inner: peer.port,
        });
        peer
    }

    pub(super) async fn unlink(&self, storage: &LocalRegistry) {
        let (grant, access) = bind_owner(self.pin.version.owner);
        let port = storage.objects(access);
        let reference = self.pin.version.reference;
        let archives = self.owner.archives(&port, &grant);
        let (key, _) = capture();
        let due = key.range.end() + chrono::TimeDelta::minutes(1);
        let before = due - chrono::TimeDelta::nanoseconds(1);
        assert_eq!(archives.expire_due(before).await.unwrap(), None);
        assert_eq!(archives.expire_due(due).await.unwrap(), Some(key.archive));
        assert_eq!(archives.expire_due(due).await.unwrap(), None);
        let range = objects::ByteRange {
            offset: 0,
            length: reference.content.bytes,
        };
        assert_eq!(
            port.open_range(&grant, reference, range).await.err(),
            Some(objects::StorageError::Missing)
        );
    }
}

struct Pause {
    archive: Arc<Archive>,
    inner: Arc<dyn SnapshotOwner>,
}

impl SnapshotOwner for Pause {
    fn capture<'a>(
        &'a self,
        grant: &'a Grant<OwnerScope>,
        key: SnapshotKey,
    ) -> Operation<'a, OwnerCapture> {
        Box::pin(async move {
            let captured = self.inner.capture(grant, key).await?;
            self.archive.entered.notify_one();
            self.archive.resume.notified().await;
            Ok(captured)
        })
    }

    fn open_image<'a>(
        &'a self,
        grant: &'a Grant<OwnerScope>,
        key: SnapshotKey,
        image: OwnerImage,
    ) -> Operation<'a, Box<dyn SnapshotBytes>> {
        self.inner.open_image(grant, key, image)
    }

    fn release<'a>(&'a self, grant: &'a Grant<OwnerScope>, key: SnapshotKey) -> Operation<'a, ()> {
        self.inner.release(grant, key)
    }
}
