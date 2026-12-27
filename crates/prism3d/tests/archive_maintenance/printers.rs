//! A second owner on the same database would not share commit notifications.
use std::{num::NonZeroU16, pin::Pin, sync::Arc};

use prism3d_contracts::{
    host::identity_v1::{
        Action, Admission, AdmissionTarget, Caller, CallerAudience, Identity, IdentityError,
        ProfileId, bind_caller_audience,
    },
    observations::{
        capture_v1::{Phase, Purpose, Sampling},
        measurements_v1::{
            BindingScope, Capability, Reading, Resource, ResourceOwner, bind_reader,
        },
        printer_v1::{Input, PrinterGraphs, series},
    },
};
use prism3d_observations::GraphPolicy;
use uuid::Uuid;

use super::{FIRST, Site, Step, at, history, start};

struct Editor(CallerAudience);

type Decision<'a> = Pin<Box<dyn Future<Output = Result<Admission, IdentityError>> + Send + 'a>>;

impl Identity for Editor {
    fn admit<'a>(&'a self, _: &'a Caller, _: AdmissionTarget) -> Decision<'a> {
        Box::pin(async { Err(IdentityError::Forbidden) })
    }

    fn authorize<'a>(&'a self, caller: &'a Caller, action: Action) -> Decision<'a> {
        Box::pin(async move {
            assert_eq!(action, Action::Administer);
            Ok(Admission::Profile(*self.0.evidence(caller)?))
        })
    }
}

#[tokio::test]
async fn printer_history_commits_notify_the_owner_registered_for_archive_maintenance() {
    let site = Site::new().await;
    site.publish(FIRST, 60).await;
    let release = site.connect();
    let mut notices = site.owner.observations().subscribe();
    let (host, audience) = bind_caller_audience();
    let caller = host.issue(ProfileId::from(Uuid::from_u128(11)));
    let (_, access) = bind_reader(ResourceOwner::Machines);
    let printers = site
        .owner
        .observations()
        .printer_history(
            access,
            Arc::new(Editor(audience)),
            NonZeroU16::MIN,
            GraphPolicy::new(vec![], None).unwrap(),
        )
        .await
        .unwrap();
    let (worker, mut clock) = start(release.maintenance, at(60));
    assert!(matches!(clock.turn().await.deadline, Step::Settled(FIRST)));
    let _writer = site.installation.writer(history()).await.unwrap();
    let mut settings = printers.settings(&caller).await.unwrap();
    settings
        .configuration
        .workshop
        .insert((Phase::Print, Purpose::History), Sampling::Full);
    printers.apply(&caller, settings, at(61)).await.unwrap();

    let machine = Uuid::from_u128(12).into();
    let revision = Uuid::from_u128(13).into();
    let series = series(
        machine,
        revision,
        Capability::Temperature,
        Uuid::from_u128(14).into(),
    );
    let input = Input {
        scope: BindingScope {
            resource: Resource::Machine(machine),
            revision,
            series,
            from: at(61),
            until: None,
        },
        id: Uuid::from_u128(15).into(),
        at: at(62),
        phase: Some(Phase::Print),
        reading: Some(Reading::Unavailable),
    };
    assert_eq!(printers.observe(input).await, Ok(true));
    assert_eq!(notices.try_recv().unwrap(), series);
    worker.shutdown().await.unwrap();
}
