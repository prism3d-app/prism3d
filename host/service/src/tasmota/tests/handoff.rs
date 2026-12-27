use super::*;
use prism3d_contracts::{
    host::{
        devices_v1::{
            Authority, BindingHold, BindingKey, BindingOwner, Outlet, PermissionHold, bind_devices,
        },
        identity_v1::{Action, Admission, Caller, bind_caller_audience},
    },
    observations::measurements_v1::ResourceOwner,
};
use tokio::{sync::oneshot, time::timeout};

pub(super) struct Delay {
    received: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
}

impl Delay {
    pub(super) async fn wait(self) {
        self.received.send(()).unwrap();
        self.release.await.unwrap();
    }
}

#[derive(Default)]
pub(super) struct Fences {
    permission: Arc<Mutex<()>>,
    binding: Arc<Mutex<()>>,
}

impl Authority for Fences {
    fn hold<'a>(&'a self, _: &'a Caller, _: Action) -> Operation<'a, PermissionHold> {
        Box::pin(async {
            Ok(PermissionHold::from_guard(
                Admission::Profile(Uuid::from_u128(1).into()),
                self.permission.clone().lock_owned().await,
            ))
        })
    }
}

impl BindingOwner for Fences {
    fn hold(&self, _: Admission, _: BindingKey) -> Operation<'_, BindingHold> {
        Box::pin(async {
            Ok(BindingHold::new(
                assignment(Capability::Switch),
                Outlet::Exclusive,
                self.binding.clone().lock_owned().await,
            ))
        })
    }
}

async fn cancel_after_send() -> (Arc<Plug>, Arc<Fences>, oneshot::Sender<()>) {
    let plug = Arc::new(Plug::outlet().await);
    let fences = Arc::new(Fences::default());
    let (grant, devices) = bind_devices(
        ResourceOwner::Machines,
        fences.clone(),
        plug.clone(),
        fences.clone(),
    );
    let caller = bind_caller_audience().0.issue(());
    let (received, accepted) = oneshot::channel();
    let (reply, release) = oneshot::channel();
    plug.peer.lock().unwrap().delayed_reply = Some(Delay { received, release });
    let key = assignment(Capability::Switch).key();
    let relay = target(Capability::Switch);
    let mut request = Box::pin(devices.set_switch(&grant, &caller, key, relay, SwitchState::On));
    tokio::select! {
        result = &mut request => panic!("unexpected response before acknowledgement: {result:?}"),
        result = accepted => result.unwrap(),
    }
    drop(request);
    assert!(plug.adapter.state.try_lock().is_err());
    assert!(fences.permission.try_lock().is_err());
    assert!(fences.binding.try_lock().is_err());
    (plug, fences, reply)
}

async fn assert_released(plug: &Plug, fences: &Fences) {
    let relay = target(Capability::Switch);
    drop(fences.permission.lock().await);
    drop(fences.binding.lock().await);
    let held = plug.hold(relay.endpoint).await.unwrap();
    assert_eq!(held.latest(), None);
    assert_eq!(plug.sent(), [(relay, SwitchState::On)]);
}

#[tokio::test]
async fn cancelling_after_send_keeps_all_three_fences_until_the_reply() {
    let (plug, fences, reply) = cancel_after_send().await;
    reply.send(()).unwrap();
    timeout(Duration::from_secs(5), assert_released(&plug, &fences))
        .await
        .unwrap();
}

#[tokio::test]
async fn a_silent_peer_releases_all_three_fences_at_timeout_and_polling_recovers() {
    let (plug, fences, _withheld_reply) = cancel_after_send().await;
    // Pause only after loopback I/O. Tokio advances to the three-second
    // request deadline while we wait for the detached handoff to finish.
    tokio::time::pause();
    timeout(
        Duration::from_millis(3_100),
        assert_released(&plug, &fences),
    )
    .await
    .unwrap();
    tokio::time::resume();

    plug.event(Event::Reconnect).await;
    let relay = target(Capability::Switch);
    let held = plug.hold(relay.endpoint).await.unwrap();
    let sample = held.latest().unwrap();
    assert_eq!(sample.observed_at(), at(40));
    assert_eq!(sample.evidence(), Evidence::Switch(Some(SwitchState::On)));
    assert_eq!(plug.sent(), [(relay, SwitchState::On)]);
}

#[tokio::test]
async fn an_uncertain_relay_only_send_does_not_allow_an_older_poll() {
    let relay = json!({"StatusNET":{"Mac":MAC},"StatusSTS":{"POWER":"OFF"}});
    let plug = Plug::start(Access::DedicatedOutlet, relay.clone()).await;
    let w = Workshop::new(plug, assignment(Capability::Switch));
    w.fixture.event(Event::LoseReply).await;
    assert_eq!(
        w.switch(&w.admin, target(Capability::Switch)).await,
        Ok(SwitchOutcome::Uncertain)
    );
    for second in [19, 20] {
        w.fixture.answer(second, relay.clone());
        assert_eq!(
            w.fixture.adapter.poll().await.unwrap_err(),
            DeviceError::NotFresh
        );
    }
    assert_eq!(w.read().await, Ok(None));
    w.fixture.answer(22, relay);
    w.fixture.adapter.poll().await.unwrap().status().unwrap();
    assert_eq!(
        w.read().await.unwrap().unwrap().sample.observed_at(),
        at(22)
    );
}

#[tokio::test]
async fn even_a_verified_poll_without_measurements_fences_the_next_poll() {
    let plug = Plug::start(Access::Monitor, json!({"StatusNET":{"Mac": MAC}})).await;
    plug.answer(19, report(45.0));
    assert_eq!(
        plug.adapter.poll().await.unwrap_err(),
        DeviceError::NotFresh
    );
}
