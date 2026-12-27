//! Only Machines' queue and qualification are fixtures. All polls go through
//! the graph port, including transient inputs that cannot be read from a store.

use super::*;
use prism3d_contracts::observations::printer_v1::{
    Input, PollDelivery, PollReceipt, PrinterGraphs, Reply, series,
};
use prism3d_observations::{GraphPolicy, PrintStart, PrinterHistory};
use std::sync::Mutex;

fn bed(second: i64) -> Input {
    let target = job().target;
    let revision = Uuid::from(target.revision).into();
    Input {
        scope: BindingScope {
            resource: Resource::Machine(target.machine),
            revision,
            series: series(target.machine, revision, Capability::Temperature, id(7)),
            from: at(2),
            until: None,
        },
        at: at(second),
        id: id(second.try_into().unwrap()),
        phase: Some(if second < 5 {
            Phase::Idle
        } else {
            Phase::Print
        }),
        reading: Some(Reading::Available {
            value: Finite::new(60.0).unwrap(),
            target: Finite::new(65.0),
            quality: Quality::Measured,
        }),
    }
}

fn request(scopes: &[BindingScope]) -> PrintStart<'_> {
    PrintStart {
        archive: id(70),
        job: job().print,
        target: job().target,
        start: at(5),
        scopes,
        policy: policy(),
    }
}

struct Polls {
    pending: Mutex<Vec<Input>>,
    crossing: Mutex<Option<Input>>,
    retire_after_delivery: Mutex<Option<BindingScope>>,
    receipt: Mutex<PollReceipt>,
}

impl Polls {
    fn new() -> Self {
        Self {
            pending: Mutex::new(vec![bed(2), bed(3), bed(4)]),
            crossing: Mutex::default(),
            retire_after_delivery: Mutex::default(),
            receipt: Mutex::new(PollReceipt {
                session: id(91),
                delivered: 0,
            }),
        }
    }
}

impl PollDelivery for Polls {
    fn settle(
        &self,
        target: MachineBinding,
        destination: Arc<dyn PrinterGraphs>,
        from: DateTime<Utc>,
    ) -> Reply<'_, PollReceipt, WriteError> {
        Box::pin(async move {
            assert_eq!(target, job().target);
            assert_eq!(from, at(3));
            let pending = std::mem::take(&mut *self.pending.lock().unwrap());
            let retiring = pending
                .is_empty()
                .then(|| self.retire_after_delivery.lock().unwrap().take())
                .flatten();
            if let Some(scope) = retiring {
                destination.retire(scope, at(11)).await?;
            }
            for input in pending {
                // No graph change: pre-event only or archive only.
                assert!(!destination.observe(input).await?);
                self.receipt.lock().unwrap().delivered += 1;
            }
            if let Some(input) = self.crossing.lock().unwrap().take() {
                self.pending.lock().unwrap().push(input);
            }
            Ok(*self.receipt.lock().unwrap())
        })
    }
}

async fn history(db: &Database) -> Arc<PrinterHistory> {
    let owner = Arc::new(db.open().await.unwrap());
    let (issuer, audience) = bind_caller_audience();
    let admin = issuer.issue(Ok::<(), IdentityError>(()));
    let port = owner
        .printer_history(
            bind_reader(ResourceOwner::Machines).1,
            Arc::new(Host(audience)),
            2.try_into().unwrap(),
            GraphPolicy::new(vec![], None).unwrap(),
        )
        .await
        .unwrap();
    let mut edit = port.settings(&admin).await.unwrap();
    edit.configuration.workshop = Schedule::from([
        ((Phase::Idle, Purpose::PreEvent), Sampling::Full),
        ((Phase::Print, Purpose::PreEvent), Sampling::Full),
        ((Phase::Print, Purpose::Archive), Sampling::Full),
    ]);
    port.apply(&admin, edit, at(1)).await.unwrap();
    port
}

async fn select(db: &Database) {
    let port = history(db).await;
    let polls = Polls::new();
    let live = port
        .provision_print(&polls, request(&[bed(2).scope]))
        .await
        .unwrap();
    assert_eq!(db.count("select count(*) from observations").await, 0);
    // Turn over the live ring after provisioning, before the terminal poll.
    let graphs: Arc<dyn PrinterGraphs> = port.clone();
    for t in [5, 6] {
        assert!(!graphs.observe(bed(t)).await.unwrap());
    }
    let outage = Input {
        phase: None,
        reading: Some(Reading::Unavailable),
        ..bed(8)
    };
    polls
        .pending
        .lock()
        .unwrap()
        .extend([outage, bed(9), bed(10)]);
    let sealed = port
        .seal_print(&polls, &live, Some(job()), Outcome::Failed, at(10))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sealed.plan().session, Session::print(job()));
    assert!(sealed.plan().gaps.is_empty());
    let expected = [bed(3), bed(4), bed(5), bed(6), outage, bed(9)].map(|input| Observation {
        id: input.id,
        series: input.scope.series,
        observed_at: input.at,
        reading: input.reading.unwrap(),
    });
    assert_eq!(rows(&sealed), expected);
    assert_eq!(
        db.count("select count(*) from observation_archives").await,
        0
    );
    assert!(
        port.seal_print(&polls, &live, None, Outcome::Failed, at(10))
            .await
            .unwrap()
            .is_none()
    );
}

both!(select, sqlite_live_print, postgres_live_print);

async fn retired(db: &Database) {
    let port = history(db).await;
    let polls = Polls::new();
    let scope = bed(2).scope;
    let mut closed = scope;
    closed.until = Some(at(11));
    assert!(matches!(
        port.provision_print(&polls, request(&[closed])).await,
        Err(ArchiveError::Conflict)
    ));
    let mut mismatched = scope;
    mismatched.from = at(1);
    assert!(matches!(
        port.provision_print(&polls, request(&[mismatched])).await,
        Err(ArchiveError::Conflict)
    ));
    let live = port
        .provision_print(&polls, request(&[scope]))
        .await
        .unwrap();
    polls.pending.lock().unwrap().push(bed(9));
    let seal = || port.seal_print(&polls, &live, Some(job()), Outcome::Failed, at(10));
    polls.receipt.lock().unwrap().session = id(92);
    assert!(matches!(seal().await, Err(ArchiveError::Conflict)));
    // Even a matching queue receipt cannot revive the retired registration.
    polls.receipt.lock().unwrap().session = id(91);
    port.retire(scope, at(11)).await.unwrap();
    assert!(matches!(seal().await, Err(ArchiveError::Conflict)));
}

both!(retired, sqlite_live_retirement, postgres_live_retirement);

async fn crossing(db: &Database) {
    let port = history(db).await;
    let polls = Polls::new();
    let scopes = [bed(2).scope];
    let provision = || port.provision_print(&polls, request(&scopes));
    polls.pending.lock().unwrap().pop();
    *polls.crossing.lock().unwrap() = Some(bed(4));
    assert!(matches!(provision().await, Err(ArchiveError::Conflict)));
    let live = provision().await.unwrap();
    polls.pending.lock().unwrap().push(bed(5));
    *polls.crossing.lock().unwrap() = Some(bed(9));
    let seal = || port.seal_print(&polls, &live, Some(job()), Outcome::Failed, at(10));
    assert!(matches!(seal().await, Err(ArchiveError::Conflict)));
    let complete = seal().await.unwrap().unwrap();
    assert_eq!(
        rows(&complete)
            .iter()
            .map(|row| row.observed_at)
            .collect::<Vec<_>>(),
        [at(3), at(4), at(5), at(9)]
    );
    // A changed retry is not a confirmed input.
    polls.pending.lock().unwrap().push(Input {
        reading: Some(Reading::Unavailable),
        ..bed(9)
    });
    assert!(matches!(seal().await, Err(ArchiveError::Conflict)));
}

both!(crossing, sqlite_live_race, postgres_live_race);

async fn stalled_read(db: &Database) {
    use std::task::{Context, Waker};

    let port = history(db).await;
    let polls = Polls::new();
    let live = port
        .provision_print(&polls, request(&[bed(2).scope]))
        .await
        .unwrap();
    assert_eq!(port.observe(bed(5)).await, Ok(false));
    let seal = || port.seal_print(&polls, &live, Some(job()), Outcome::Failed, at(10));
    // Delivery has no queued work and the sampler is idle. Suspend sealing
    // at the database read; it cannot make progress until polled again.
    let mut paused = Box::pin(seal());
    assert!(
        paused
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), port.observe(bed(9)))
            .await
            .expect("archive selection blocked poll ingestion"),
        Ok(false)
    );
    polls.receipt.lock().unwrap().delivered += 1;
    assert!(matches!(paused.await, Err(ArchiveError::Conflict)));
    let fresh = seal().await.unwrap().unwrap();
    assert_eq!(rows(&fresh).last().unwrap().observed_at, at(9));

    // The same delivery receipt is insufficient if the registered channel
    // was retired after the read but before the final sampler check.
    polls.pending.lock().unwrap().push(bed(10));
    *polls.retire_after_delivery.lock().unwrap() = Some(bed(2).scope);
    assert!(matches!(seal().await, Err(ArchiveError::Conflict)));
}

both!(
    stalled_read,
    sqlite_live_stalled_read,
    postgres_live_stalled_read
);
