//! Hold a particular Host decision, not the printer or its delivery task.

use std::{
    pin::Pin,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use prism3d_contracts::{
    host::identity_v1::{Action, Admission, AdmissionTarget, Identity},
    observations::capture_v1::{Administration, Settings},
};
use tokio::sync::Notify;

use super::*;

struct Gate {
    skip_first: AtomicBool,
    waiting: Notify,
    release: Notify,
}

type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Gate {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(async { Err(IdentityError::Forbidden) })
    }

    fn authorize<'a>(&'a self, _: &'a Caller, action: Action) -> Decision<'a> {
        Box::pin(async move {
            assert_eq!(action, Action::Administer);
            if self.skip_first.swap(false, Ordering::SeqCst) {
                return Ok(Admission::Profile(id(8)));
            }
            self.waiting.notify_one();
            self.release.notified().await;
            Err(IdentityError::Forbidden)
        })
    }
}

async fn fixture(block_initial: bool) -> (Fixture, Arc<Gate>, Settings) {
    let gate = Arc::new(Gate {
        skip_first: AtomicBool::new(true),
        waiting: Notify::new(),
        release: Notify::new(),
    });
    let f = Fixture::with_identity(gate.clone(), bind_caller_audience().0.issue(())).await;
    assert_eq!(f.port.observe(poll(1)).await, Ok(false));
    let mut edit = f.port.settings(&f.admin).await.unwrap();
    edit.configuration.workshop = Preset::Diagnostics.schedule();
    gate.skip_first.store(!block_initial, Ordering::SeqCst);
    (f, gate, edit)
}

#[tokio::test]
async fn a_blocked_read_authorization_does_not_stop_printer_delivery() {
    let (f, gate, _) = fixture(true).await;
    let inspect = f.port.inspect(&f.admin, None);
    let poll = async {
        gate.waiting.notified().await;
        assert_eq!(f.port.observe(poll(2)).await, Ok(false));
        gate.release.notify_one();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(inspect, poll)
    })
    .await
    .expect("a poll must not wait for Admin approval");
    assert!(matches!(
        result,
        Err(PolicyError::Access(IdentityError::Forbidden))
    ));
}

#[tokio::test]
async fn installation_settings_and_apply_never_wait_for_host_with_the_sampler() {
    let (f, gate, edit) = fixture(true).await;
    for second in [2, 3] {
        let operation = async {
            if second == 2 {
                f.port
                    .settings(&f.admin)
                    .await
                    .map(|_| ())
                    .map_err(Into::into)
            } else {
                f.port
                    .apply(&f.admin, edit.clone(), at(4))
                    .await
                    .map(|_| ())
            }
        };
        let deliver = async {
            gate.waiting.notified().await;
            assert_eq!(f.port.observe(poll(second)).await, Ok(false));
            gate.release.notify_one();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(operation, deliver)
        })
        .await
        .expect("Host admission must not own the sampler");
        assert_eq!(
            result,
            Err(PolicyError::Access(IdentityError::Forbidden).into())
        );
    }
}

#[tokio::test]
async fn a_poll_queued_during_staging_interrupts_the_later_authorization() {
    let (f, gate, edit) = fixture(false).await;
    // Start the save first. Its initial authorization is immediately ready,
    // so the poll queues while the save is staging its database transaction.
    let (result, observed) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(biased; f.port.save(&f.admin, edit), f.port.observe(poll(2)))
    })
    .await
    .expect("the producer arrived before the precommit check");
    assert_eq!(result, Err(PolicyError::Conflict));
    assert_eq!(observed, Ok(false));
    gate.skip_first.store(true, Ordering::SeqCst);
    assert_eq!(
        f.port.settings(&f.admin).await.unwrap().configuration,
        Default::default()
    );
}

#[tokio::test]
async fn a_poll_preempts_a_stalled_precommit_check_without_installing_the_edit() {
    let (f, gate, edit) = fixture(false).await;
    let save = f.port.save(&f.admin, edit);
    let poll = async {
        gate.waiting.notified().await;
        f.port.observe(poll(2)).await
    };
    let (result, observed) =
        tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(save, poll) })
            .await
            .expect("a queued poll must break the stalled decision");
    assert_eq!(result, Err(PolicyError::Conflict));
    assert_eq!(observed, Ok(false));
    gate.skip_first.store(true, Ordering::SeqCst);
    assert_eq!(
        f.port.settings(&f.admin).await.unwrap().configuration,
        Default::default()
    );
}

#[tokio::test]
async fn losing_authority_after_staging_rolls_back_the_policy_and_coverage() {
    let (f, gate, edit) = fixture(false).await;
    let revision = edit.revision;
    let revoke = async {
        gate.waiting.notified().await;
        gate.release.notify_one();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(f.port.save(&f.admin, edit), revoke)
    })
    .await
    .expect("save rechecks before committing");
    assert_eq!(result, Err(PolicyError::Access(IdentityError::Forbidden)));
    gate.skip_first.store(true, Ordering::SeqCst);
    let view = f.port.inspect(&f.admin, None).await.unwrap();
    assert_eq!(view.settings.revision, revision);
    assert_eq!(view.settings.configuration, Default::default());
    assert_eq!(f.port.observe(poll(2)).await, Ok(false));
}
