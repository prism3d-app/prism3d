use std::pin::Pin;

use futures_util::FutureExt;
use prism3d_contracts::host::{
    configuration_v1::SourceId,
    source_bindings_v1::{
        BindingOwner, BindingPresence, BindingReadError, SourceBindings, SourceBindingsGrant,
        SourceChangeError, bind_source_bindings,
    },
};

use super::*;

struct Owner<'a> {
    adapter: &'a Matter,
    state: Result<BindingPresence, BindingReadError>,
}

impl SourceBindings for Owner<'_> {
    fn binding_presence<'a>(
        &'a self,
        _: &'a SourceBindingsGrant,
        selected: SourceId,
    ) -> Pin<Box<dyn Future<Output = Result<BindingPresence, BindingReadError>> + Send + 'a>> {
        Box::pin(async move {
            assert_eq!(selected, source().source);
            assert!(
                self.adapter.active.try_read().is_err(),
                "new edits cannot race the reverse check"
            );
            self.state
        })
    }
}

#[tokio::test]
async fn retirement_fences_new_edits_until_the_host_commits_or_rolls_back() {
    let w = Workshop::new(
        Device::start(Capability::Power).await,
        assignment(Capability::Power),
    );
    let adapter = &w.fixture.adapter;
    let (grant, _access) = bind_source_bindings();
    let owner = Owner {
        adapter,
        state: Ok(BindingPresence::Clear),
    };
    let retire = || {
        adapter.retire(
            w.host.as_ref(),
            &w.admin,
            source(),
            SourceBindingChecks {
                machines: BindingCheck::Installed {
                    port: &owner,
                    grant: &grant,
                },
                filament: BindingCheck::Omitted,
            },
        )
    };
    let edit = || w.devices.hold_edit(&w.grant, &w.admin, w.edit());
    let rollback = retire().await.unwrap();
    assert!(edit().now_or_never().is_none());
    drop(rollback);
    let held = edit().await.unwrap();
    assert!(retire().now_or_never().is_none());
    drop(held);
    let reservation = retire().await.unwrap();
    let waiting = edit();
    tokio::pin!(waiting);
    assert!(waiting.as_mut().now_or_never().is_none());
    reservation.revoke();
    assert_eq!(waiting.await.err(), Some(DeviceError::SourceChanged));
    assert_eq!(adapter.discover().await, Ok(None));
}

#[tokio::test]
async fn bound_or_unverifiable_filament_prevents_retirement_and_replacement() {
    let d = Device::start(Capability::Power).await;
    let (grant, _access) = bind_source_bindings();
    let owner = BindingOwner::Filament;
    let error = BindingReadError::Unavailable;
    for (state, expected) in [
        (Ok(BindingPresence::Bound), SourceChangeError::Bound(owner)),
        (Err(error), SourceChangeError::Unverified { owner, error }),
    ] {
        let port = Owner {
            adapter: &d.adapter,
            state,
        };
        let checks = SourceBindingChecks {
            machines: BindingCheck::Omitted,
            filament: BindingCheck::Installed {
                port: &port,
                grant: &grant,
            },
        };
        let change = d
            .adapter
            .retire(&d.admin, &d.admin.caller, source(), checks)
            .await;
        assert_eq!(change.err(), Some(ChangeError::Bindings(expected)));
    }
    let enrollment = (*d.adapter.active.read().await.as_ref().unwrap().enrollment).clone();
    let mut next = ids();
    next.version.revision = Uuid::new_v4().into();
    next.generation = Uuid::new_v4().into();
    assert_eq!(
        d.adapter.configure(Some(source()), next, enrollment).await,
        Err(DeviceError::SourceChanged)
    );
    assert_eq!(d.latest().await.evidence(), watts(42.0));
}
