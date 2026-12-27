//! The same producer grant, live capture window and scoped replay cursor
//! must survive a lost receipt reply, but not an intervening control commit.

use super::*;
use crate::capture::{Receipt, Recorder, recovery};
use prism3d_contracts::observations::{
    capture_v1::{
        Required, Requirement,
        recovery::{Access, Detector, Error, Recovery},
    },
    measurements_v1::{Observation, ProducerGrant, ReadError, ReplayError},
};
use tokio::sync::Mutex;

struct Fixture {
    recorder: Arc<Mutex<Recorder>>,
    producer: ProducerGrant,
    observation: Observation,
    port: Arc<dyn Recovery>,
    issuer: HistoryIssuer,
    requirement: Requirement,
}

impl Fixture {
    async fn new(owner: &Observations) -> Self {
        let first = input(1, 1, 42.);
        let scope = first.scope;
        let series = scope.series;
        owner
            .activate(series.source, None, series.generation)
            .await
            .unwrap();
        let mut recorder = owner
            .recorder(Arc::new(Admin), 2.try_into().unwrap())
            .await
            .unwrap();
        let admin = bind_caller_audience().0.issue(());
        let mut edit = recorder.policy().settings(&admin).await.unwrap();
        edit.configuration
            .workshop
            .insert((Phase::Print, Purpose::Detector), Sampling::Full);
        recorder.apply(&admin, edit, at(0)).await.unwrap();
        let requirement = Requirement {
            rule: Uuid::from_u128(18).into(),
            detail: Required::EveryReading,
        };
        let mut peer = scope;
        peer.resource = Resource::Machine(Uuid::from_u128(23).into());
        let consumers = vec![
            Consumer {
                scope: peer,
                requirements: vec![],
            },
            Consumer {
                scope,
                requirements: vec![requirement],
            },
        ];
        let producer = recorder
            .register(series, consumers, Phase::Print, at(0))
            .await
            .unwrap();
        let observation = Observation {
            series,
            id: first.id,
            observed_at: first.at,
            reading: first.reading.unwrap(),
        };
        let (issuer, access) = bind_reader(ResourceOwner::Machines);
        let recorder = Arc::new(Mutex::new(recorder));
        let port = recovery(recorder.clone(), access);
        Self {
            recorder,
            producer,
            observation,
            port,
            issuer,
            requirement,
        }
    }

    async fn read(&self) -> Result<Detector, Error> {
        let grant = self
            .issuer
            .issue(input(1, 1, 42.).scope, ReadPurpose::Recovery)
            .unwrap();
        self.port
            .hold(&grant, self.requirement, Access::Background)
            .await
    }

    async fn lose(&self, committed: bool) {
        let mut recorder = self.recorder.lock().await;
        let result = LOST_REPLY
            .scope(committed, recorder.submit(&self.producer, self.observation))
            .await;
        assert_eq!(result, Err(WriteError::Unavailable));
        drop(recorder);
        assert_eq!(
            self.read().await.err(),
            Some(Error::Replay(ReplayError::Read(ReadError::Unavailable)))
        );
    }
}

async fn retry(owner: Observations, committed: bool) {
    let f = Fixture::new(&owner).await;
    let before = f.read().await.unwrap();
    let (window, cursor) = (before.window, before.tail);
    drop(before);
    f.lose(committed).await;
    let mut recorder = f.recorder.lock().await;
    let (foreign, _) =
        prism3d_contracts::observations::measurements_v1::bind_producer(f.observation.series);
    assert_eq!(
        recorder.submit(&foreign, f.observation).await,
        Err(WriteError::Forbidden)
    );
    let changed = Observation {
        reading: Reading::Unavailable,
        ..f.observation
    };
    assert_eq!(
        recorder.submit(&f.producer, changed).await,
        Err(WriteError::Conflict)
    );
    let expected = if committed {
        Receipt::Duplicate
    } else {
        Receipt::Committed
    };
    assert_eq!(
        recorder.submit(&f.producer, f.observation).await,
        Ok(expected)
    );
    drop(recorder);
    let after = f.read().await.unwrap();
    assert_eq!(after.window, window);
    assert_eq!(after.tail.position, 1);
    let proof = f.issuer.issue(cursor.scope, ReadPurpose::Recovery).unwrap();
    let page = after
        .reader
        .catch_up(&proof, Some(cursor), NonZeroU32::MIN)
        .await
        .unwrap();
    assert_eq!(page.next(), after.tail);
    assert_eq!(page.inputs()[0].observation, f.observation);
}

async fn intervening_edit(owner: Observations) {
    let f = Fixture::new(&owner).await;
    f.lose(true).await;
    let mut replacement = owner
        .recorder(Arc::new(Admin), 2.try_into().unwrap())
        .await
        .unwrap();
    let admin = bind_caller_audience().0.issue(());
    let mut edit = replacement.policy().settings(&admin).await.unwrap();
    edit.configuration.workshop.clear();
    replacement.apply(&admin, edit, at(2)).await.unwrap();
    assert_eq!(
        f.recorder
            .lock()
            .await
            .submit(&f.producer, f.observation)
            .await,
        Err(WriteError::Conflict)
    );
    assert_eq!(
        f.read().await.err(),
        Some(Error::Replay(ReplayError::Read(ReadError::Absent)))
    );
}

#[tokio::test]
async fn sqlite_detector_retry_keeps_only_the_confirmed_window() {
    let dir = tempfile::tempdir().unwrap();
    let open = async |name: &str| {
        Observations::sqlite(&dir.path().join(name), history())
            .await
            .unwrap()
    };
    retry(open("committed").await, true).await;
    retry(open("rollback").await, false).await;
    intervening_edit(open("diverged").await).await;
}

#[tokio::test]
async fn postgres_detector_retry_keeps_only_the_confirmed_window() {
    for committed in [true, false] {
        let db = test_support::postgres().await;
        retry(
            Observations::postgres(&db.url, history()).await.unwrap(),
            committed,
        )
        .await;
    }
    let db = test_support::postgres().await;
    intervening_edit(Observations::postgres(&db.url, history()).await.unwrap()).await;
}
