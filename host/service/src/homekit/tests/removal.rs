use std::pin::Pin;

use prism3d_contracts::host::{
    configuration_v1::SourceId,
    source_bindings_v1::{
        BindingCheck, BindingOwner, BindingPresence, BindingReadError, SourceBindingChecks,
        SourceBindings, SourceBindingsGrant, SourceChangeError, bind_source_bindings,
    },
};
use tokio::sync::Notify;

use super::*;

pub(super) fn no_owners() -> SourceBindingChecks<'static> {
    SourceBindingChecks {
        machines: BindingCheck::Omitted,
        filament: BindingCheck::Omitted,
    }
}

pub(super) async fn unpair(adapter: &HomeKit) -> Result<(), Error> {
    admin()
        .removal(adapter, source(), no_owners())
        .await?
        .unpair()
        .await
}

struct Owner {
    answer: Result<BindingPresence, BindingReadError>,
    proceed: Notify,
}

impl SourceBindings for Owner {
    fn binding_presence<'a>(
        &'a self,
        _: &'a SourceBindingsGrant,
        id: SourceId,
    ) -> Pin<Box<dyn Future<Output = Result<BindingPresence, BindingReadError>> + Send + 'a>> {
        Box::pin(async move {
            assert_eq!(id, source().source);
            self.proceed.notified().await;
            self.answer
        })
    }
}

fn owners<'a>(owner: &'a Owner, grant: &'a SourceBindingsGrant) -> SourceBindingChecks<'a> {
    SourceBindingChecks {
        machines: BindingCheck::Omitted,
        filament: BindingCheck::Installed { port: owner, grant },
    }
}

#[tokio::test]
async fn no_edit_can_slip_between_reverse_probe_and_removal_commit() {
    let d = Device::new(vec![temperature()]).await;
    d.poll(20).await;
    let w = Workshop::new(d, assignment(Temperature));
    let (grant, _) = bind_source_bindings();
    let owner = Owner {
        answer: Ok(BindingPresence::Clear),
        proceed: Notify::new(),
    };
    let reserve = admin().removal(&w.fixture.adapter, source(), owners(&owner, &grant));
    tokio::pin!(reserve);
    assert!(futures_util::poll!(&mut reserve).is_pending());
    let edit = w.devices.hold_edit(&w.grant, &w.admin, w.edit());
    tokio::pin!(edit);
    assert!(futures_util::poll!(&mut edit).is_pending());
    owner.proceed.notify_one();
    let mut guard = reserve.await.unwrap();
    assert!(futures_util::poll!(&mut edit).is_pending());
    guard.unpair().await.unwrap();
    assert!(futures_util::poll!(&mut edit).is_pending());
    drop(guard);
    assert_eq!(edit.await.err(), Some(DeviceError::SourceChanged));
    assert_eq!(w.fixture.accessory.state.lock().await.controller, None);
}

#[tokio::test]
async fn bound_or_unverifiable_owner_leaves_pairing_and_registration_intact() {
    let d = Device::new(vec![humidity()]).await;
    let (grant, _) = bind_source_bindings();
    for (answer, expected) in [
        (
            Ok(BindingPresence::Bound),
            SourceChangeError::Bound(BindingOwner::Filament),
        ),
        (
            Err(BindingReadError::Unavailable),
            SourceChangeError::Unverified {
                owner: BindingOwner::Filament,
                error: BindingReadError::Unavailable,
            },
        ),
    ] {
        let owner = Owner {
            answer,
            proceed: Notify::new(),
        };
        owner.proceed.notify_one();
        assert_eq!(
            admin()
                .removal(&d.adapter, source(), owners(&owner, &grant))
                .await
                .err(),
            Some(Error::Bindings(expected))
        );
    }
    assert_eq!(
        d.poll(20).await.samples[0].evidence(),
        measurement(Unit::Percent, 48.0)
    );
}
