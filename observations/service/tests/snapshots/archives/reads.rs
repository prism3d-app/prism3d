use super::*;
use std::{future::Future, pin::Pin, sync::Arc};

use prism3d_contracts::{
    host::identity_v1::{
        Action, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError, ProfileId,
        bind_caller_audience,
    },
    observations::archives_v1::{
        self as reads, ArchiveAccess, ArchiveReader, ReadError, RecordedSession, Request, Scope,
    },
};
use prism3d_observations::archive::ReadLimits;
use tokio::sync::Notify;

type Check<'a, T> = Pin<Box<dyn Future<Output = Result<T, IdentityError>> + Send + 'a>>;

struct Gate {
    audience: CallerAudience,
    permission: Mutex<Result<Scope, IdentityError>>,
    profile: Mutex<Result<ProfileId, IdentityError>>,
    pause: Mutex<Option<Arc<Pause>>>,
}

impl Identity for Gate {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Check<'a, ProfileId> {
        panic!("archive access needs a decision, not just sign-in")
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Check<'a, ProfileId> {
        Box::pin(async move {
            assert_eq!(action, Action::ViewWorkshop);
            self.audience.evidence::<()>(caller)?;
            *self.profile.lock().unwrap()
        })
    }
}

impl ArchiveAccess for Gate {
    fn authorize<'a>(&'a self, _: &'a Caller, _: Request) -> Check<'a, Scope> {
        Box::pin(async move {
            let pause = self.pause.lock().unwrap().take();
            if let Some(pause) = pause {
                pause.wait().await;
            }
            *self.permission.lock().unwrap()
        })
    }
}

fn scope() -> Scope {
    let place = Uuid::from_u128(11).into();
    Scope {
        archive: Uuid::from_u128(10).into(),
        session: RecordedSession::Drying {
            session: Uuid::from_u128(12).into(),
            place,
        },
        binding: BindingScope {
            resource: Resource::Place(place),
            from: at(110),
            until: Some(at(150)),
            ..machine()
        },
    }
}

fn gate() -> (Gate, Caller) {
    let (issuer, audience) = bind_caller_audience();
    let gate = Gate {
        audience,
        permission: Mutex::new(Ok(scope())),
        profile: Mutex::new(Ok(Uuid::from_u128(73).into())),
        pause: Mutex::new(None),
    };
    (gate, issuer.issue(()))
}

fn request() -> Request {
    Request {
        archive: scope().archive,
        series: series(),
        range: TimeRange::new(at(111), at(130)).unwrap(),
    }
}

fn limits() -> ReadLimits {
    ReadLimits {
        decoded_bytes: NonZeroU32::new(1_048_576).unwrap(),
        timeout_ms: NonZeroU32::new(10_000).unwrap(),
    }
}

#[derive(Default)]
pub(super) struct Pause {
    entered: Notify,
    resume: Notify,
}

impl Pause {
    pub(super) async fn wait(&self) {
        self.entered.notify_one();
        self.resume.notified().await;
    }

    fn install(objects: &Objects) -> Arc<Self> {
        let pause = Arc::new(Self::default());
        objects.0.lock().unwrap().pause = Some(pause.clone());
        pause
    }

    async fn during(
        &self,
        mut read: impl Future<Output = Result<reads::Slice, ReadError>> + Unpin,
        change: impl Future<Output = ()>,
    ) -> Result<reads::Slice, ReadError> {
        tokio::select! {
            result = &mut read => panic!("returned before the expected pause: {result:?}"),
            () = self.entered.notified() => {}
        }
        change.await;
        self.resume.notify_one();
        read.await
    }
}

async fn scoped(db: &Observations) {
    let (objects, published) = link(db).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    let reader = archive.reader(ResourceOwner::Filament, &gate, &gate, limits());
    objects.0.lock().unwrap().opens.clear();
    let slice = reader.read(&caller, request()).await.unwrap();
    assert_eq!(objects.0.lock().unwrap().opens, published.objects);
    assert_eq!(slice.observations.len(), 1);
    assert_eq!(slice.observations[0].observed_at, at(111));
    assert_eq!(slice.observations[0].reading, Reading::Unavailable);
    assert_eq!(
        slice.session_gaps,
        [reads::Gap {
            over: TimeRange::new(at(120), at(130)).unwrap(),
            reason: GapReason::Disabled
        }]
    );
    denied(&archive, &objects, &caller).await;
    archive.expire(request().archive.into()).await.unwrap();
    assert_eq!(
        reader.read(&caller, request()).await,
        Err(ReadError::Expired)
    );
    let mut wrong = scope();
    wrong.binding.revision = Uuid::from_u128(101).into();
    *gate.permission.lock().unwrap() = Ok(wrong);
    assert_eq!(
        reader.read(&caller, request()).await,
        Err(ReadError::Missing)
    );
}

async fn denied(archive: &Archives<'_>, objects: &Objects, foreign: &Caller) {
    let (gate, caller) = gate();
    let reader = archive.reader(ResourceOwner::Filament, &gate, &gate, limits());
    let denied = Err(ReadError::Access(IdentityError::Forbidden));
    objects.0.lock().unwrap().opens.clear();
    assert_eq!(
        reader.read(foreign, request()).await,
        Err(ReadError::Access(IdentityError::NotAdmitted))
    );
    let machine_reader = archive.reader(ResourceOwner::Machines, &gate, &gate, limits());
    assert_eq!(machine_reader.read(&caller, request()).await, denied);
    let mut mismatched = scope();
    mismatched.binding.resource = machine().resource;
    *gate.permission.lock().unwrap() = Ok(mismatched);
    assert_eq!(reader.read(&caller, request()).await, denied);
    *gate.permission.lock().unwrap() = Ok(scope());
    for invalid in [
        Request {
            archive: Uuid::from_u128(123).into(),
            ..request()
        },
        Request {
            series: fan().series,
            ..request()
        },
        Request {
            range: TimeRange::new(at(109), at(130)).unwrap(),
            ..request()
        },
        Request {
            range: TimeRange::new(at(110), at(151)).unwrap(),
            ..request()
        },
    ] {
        assert_eq!(reader.read(&caller, invalid).await, denied);
    }
    let missing = Request {
        archive: Uuid::new_v4().into(),
        ..request()
    };
    *gate.permission.lock().unwrap() = Ok(Scope {
        archive: missing.archive,
        ..scope()
    });
    assert_eq!(reader.read(&caller, missing).await, Err(ReadError::Missing));
    let mut wrong = scope();
    wrong.session = RecordedSession::Drying {
        session: Uuid::from_u128(70).into(),
        place: Uuid::from_u128(11).into(),
    };
    *gate.permission.lock().unwrap() = Ok(wrong);
    assert_eq!(
        reader.read(&caller, request()).await,
        Err(ReadError::Missing)
    );
    *gate.permission.lock().unwrap() = Err(IdentityError::Forbidden);
    assert_eq!(reader.read(&caller, request()).await, denied);
    assert!(objects.0.lock().unwrap().opens.is_empty());
}

#[tokio::test]
async fn sqlite_reads_only_the_authorized_session_and_interval() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    scoped(&db).await;
}

#[tokio::test]
async fn postgres_reads_only_the_authorized_session_and_interval() {
    let root = test_support::postgres().await;
    let db = Observations::postgres(&root.url, point().history)
        .await
        .unwrap();
    scoped(&db).await;
}

fn decoded_bytes(chunk: &Chunk) -> u32 {
    let mut output = Vec::new();
    flate2::read::GzDecoder::new(chunk.bytes())
        .read_to_end(&mut output)
        .unwrap();
    u32::try_from(output.len()).unwrap()
}

fn print_frame(ordinal: u32, binding: BindingScope, start: i64) -> Chunk {
    let key = ChunkKey {
        archive: request().archive.into(),
        ordinal,
        binding: binding.into(),
        range: TimeRange::new(at(start), at(start + 30)).unwrap(),
    };
    let rows = [0, 11, 29].map(|offset| Observation {
        id: Uuid::new_v4().into(),
        observed_at: at(start + offset),
        series: binding.series,
        reading: Reading::Unavailable,
    });
    Chunk::encode(key, &rows).unwrap()
}

async fn prepare_print(archive: &Archives<'_>, gate: &Gate, caller: &Caller) -> Published {
    let reader = archive.reader(ResourceOwner::Machines, gate, gate, limits());
    let record = RecordedPrint {
        print: Uuid::from_u128(120).into(),
        target: MachineBinding {
            machine: Uuid::from_u128(14).into(),
            revision: Uuid::from_u128(121).into(),
        },
        recorded_at: at(150),
        threshold: RecordingThreshold::FirstFlow,
    };
    let authorized = Scope {
        session: RecordedSession::Print(record),
        binding: machine(),
        ..scope()
    };
    let other = BindingScope {
        revision: Uuid::new_v4().into(),
        ..machine()
    };
    let chunks = [
        print_frame(0, other, 100),
        print_frame(1, machine(), 100),
        print_frame(2, machine(), 130),
    ];
    let plan = Plan {
        session: Session::print(record),
        frames: chunks.iter().map(Chunk::frame).collect(),
        ..plan()
    };
    archive.prepare(&plan).await.unwrap();
    let mut stale = record;
    stale.target.revision = Uuid::new_v4().into();
    *gate.permission.lock().unwrap() = Ok(Scope {
        session: RecordedSession::Print(stale),
        ..authorized
    });
    assert_eq!(
        reader.read(caller, request()).await,
        Err(ReadError::Missing)
    );
    *gate.permission.lock().unwrap() = Ok(authorized);
    assert_eq!(
        reader.read(caller, request()).await,
        Err(ReadError::Pending)
    );
    for chunk in &chunks {
        archive.stage(chunk).await.unwrap();
    }
    archive.finalize(request().archive.into()).await.unwrap()
}

#[tokio::test]
async fn print_reads_skip_other_bindings_and_adjacent_frames_and_recheck_after_io() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    let reader = archive.reader(ResourceOwner::Machines, &gate, &gate, limits());
    let published = prepare_print(&archive, &gate, &caller).await;
    objects.0.lock().unwrap().opens.clear();
    let slice = reader.read(&caller, request()).await.unwrap();
    assert_eq!(objects.0.lock().unwrap().opens, [published.objects[1]]);
    assert_eq!(slice.observations.len(), 2);
    assert_eq!(slice.observations[0].observed_at, at(111));
    assert_eq!(slice.observations[1].observed_at, at(129));
    let pause = Pause::install(&objects);
    let switch_profile = async {
        *gate.profile.lock().unwrap() = Ok(Uuid::from_u128(74).into());
    };
    let result = pause
        .during(reader.read(&caller, request()), switch_profile)
        .await;
    assert_eq!(result, Err(ReadError::Access(IdentityError::Forbidden)));

    let pause = Pause::install(&objects);
    let revoke = async {
        *gate.profile.lock().unwrap() = Err(IdentityError::NotAdmitted);
    };
    let result = pause.during(reader.read(&caller, request()), revoke).await;
    assert_eq!(result, Err(ReadError::Access(IdentityError::NotAdmitted)));
    assert_eq!(reader.read(&caller, request()).await, result);

    *gate.profile.lock().unwrap() = Ok(Uuid::from_u128(73).into());
    let pause = Pause::install(&objects);
    let expire = async {
        archive.expire(request().archive.into()).await.unwrap();
    };
    let result = pause.during(reader.read(&caller, request()), expire).await;
    assert_eq!(result, Err(ReadError::Expired));
}

#[tokio::test]
async fn expiry_during_final_authorization_blocks_new_reads_but_does_not_recall_the_copy() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let objects = Objects::default();
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    prepare_print(&archive, &gate, &caller).await;
    let reader = archive.reader(ResourceOwner::Machines, &gate, &gate, limits());
    let expected = reader.read(&caller, request()).await.unwrap();

    // Exactly one intersecting frame. Arm the next domain check only once
    // that frame is open, so we pause after the post-I/O owner snapshot.
    let storage = Pause::install(&objects);
    let permission = Arc::new(Pause::default());
    let read = storage.during(reader.read(&caller, request()), async {
        *gate.pause.lock().unwrap() = Some(permission.clone());
    });
    let result = permission
        .during(Box::pin(read), async {
            archive.expire(request().archive.into()).await.unwrap();
            assert_eq!(
                reader.read(&caller, request()).await,
                Err(ReadError::Expired)
            );
        })
        .await;
    assert_eq!(result, Ok(expected));
}

#[tokio::test]
async fn the_budget_covers_all_decoded_bytes_before_filtering() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let (objects, _) = link(&db).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    let total = decoded_bytes(&chunk(0)) + decoded_bytes(&chunk(1));
    let read = |budget| {
        archive.reader(
            ResourceOwner::Filament,
            &gate,
            &gate,
            ReadLimits {
                decoded_bytes: NonZeroU32::new(budget).unwrap(),
                ..limits()
            },
        )
    };
    assert_eq!(
        read(total - 1).read(&caller, request()).await,
        Err(ReadError::Limit)
    );
    assert_eq!(
        read(total)
            .read(&caller, request())
            .await
            .unwrap()
            .observations
            .len(),
        1
    );
    objects.0.lock().unwrap().fault = Some(Fault::Damaged);
    assert_eq!(
        read(total).read(&caller, request()).await,
        Err(ReadError::Unavailable)
    );
}

#[tokio::test]
async fn a_changed_binding_during_io_denies_the_request_before_the_next_frame() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let (objects, _) = link(&db).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    let reader = archive.reader(ResourceOwner::Filament, &gate, &gate, limits());
    let pause = Pause::install(&objects);
    objects.0.lock().unwrap().opens.clear();
    let rebind = async {
        let mut other = scope();
        other.binding.revision = Uuid::from_u128(100).into();
        *gate.permission.lock().unwrap() = Ok(other);
    };
    let result = pause.during(reader.read(&caller, request()), rebind).await;
    assert_eq!(result, Err(ReadError::Access(IdentityError::Forbidden)));
    assert_eq!(objects.0.lock().unwrap().opens.len(), 1);
}

#[tokio::test]
async fn the_deadline_includes_waiting_for_storage() {
    let dir = tempfile::tempdir().unwrap();
    let db = Observations::sqlite(&dir.path().join("owner.db"), point().history)
        .await
        .unwrap();
    let (objects, _) = link(&db).await;
    let (grant, _) = bind_owner(Uuid::from_u128(4).into());
    let archive = db.archives(&objects, &grant);
    let (gate, caller) = gate();
    let reader = archive.reader(ResourceOwner::Filament, &gate, &gate, limits());
    let pause = Pause::install(&objects);
    let mut read = reader.read(&caller, request());
    tokio::select! {
        result = &mut read => panic!("returned before opening Storage: {result:?}"),
        () = pause.entered.notified() => {}
    }
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(11)).await;
    assert_eq!(read.await, Err(ReadError::Limit));
}
