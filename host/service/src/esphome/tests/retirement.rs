use std::{future::Future, pin::Pin};

use prism3d_contracts::host::{
    configuration_v1::SourceId,
    identity_v1::{Admission, IdentityError},
    source_bindings_v1::{
        BindingCheck, BindingPresence, BindingReadError, SourceBindings, SourceBindingsGrant,
        bind_source_bindings,
    },
};

use super::*;

pub(super) fn admin() -> Administration<'static> {
    Administration {
        permission: PermissionHold::from_guard(Admission::Profile(Uuid::from_u128(50).into()), ()),
        checks: SourceBindingChecks {
            machines: BindingCheck::Omitted,
            filament: BindingCheck::Omitted,
        },
    }
}

struct Owner {
    presence: Result<BindingPresence, BindingReadError>,
    adapter: Arc<Device>,
}

impl SourceBindings for Owner {
    fn binding_presence<'a>(
        &'a self,
        _: &'a SourceBindingsGrant,
        id: SourceId,
    ) -> Pin<Box<dyn Future<Output = Result<BindingPresence, BindingReadError>> + Send + 'a>> {
        Box::pin(async move {
            assert_eq!(id, source().source);
            // The exclusive side must already exclude new source holds.
            assert!(self.adapter.adapter.source.try_read().is_err());
            self.presence
        })
    }
}

struct Admin(Arc<()>);

impl Authority for Admin {
    fn hold<'a>(&'a self, _: &'a Caller, action: Action) -> Operation<'a, PermissionHold> {
        assert_eq!(action, Action::Administer);
        Box::pin(async move {
            Ok(PermissionHold::from_guard(
                Admission::Profile(Uuid::from_u128(50).into()),
                self.0.clone(),
            ))
        })
    }
}

#[tokio::test]
async fn a_clear_check_retains_admin_and_source_until_the_removal_is_applied() {
    let workshop = Workshop::new(Device::meter().await, assignment(Capability::Power));
    let (grant, _) = bind_source_bindings();
    let owner = Owner {
        presence: Ok(BindingPresence::Clear),
        adapter: workshop.fixture.clone(),
    };
    let checks = SourceBindingChecks {
        machines: BindingCheck::Installed {
            port: &owner,
            grant: &grant,
        },
        filament: BindingCheck::Omitted,
    };
    let admin = Admin(Arc::new(()));
    let permission = Administration::hold(&admin, &workshop.admin, checks)
        .await
        .unwrap();
    let adapter = &workshop.fixture.adapter;
    let change = adapter.prepare_removal(permission, source()).await.unwrap();
    assert_eq!(Arc::strong_count(&admin.0), 2);
    assert!(adapter.source.try_read().is_err());
    change.apply();
    assert_eq!(Arc::strong_count(&admin.0), 1);
    assert_eq!(workshop.read().await, Err(DeviceError::SourceChanged));
}

#[tokio::test]
async fn retirement_and_generation_replacement_require_admin_and_clear_owner_checks() {
    let workshop = Workshop::new(Device::meter().await, assignment(Capability::Power));
    let device = &workshop.fixture;
    let (grant, _) = bind_source_bindings();
    let mut owner = Owner {
        presence: Ok(BindingPresence::Bound),
        adapter: device.clone(),
    };
    let authority = workshop.host.as_ref();
    let denied = Administration::hold(authority, &workshop.member, admin().checks).await;
    assert_eq!(
        denied.err(),
        Some(DeviceError::Identity(IdentityError::Forbidden))
    );

    let machines = BindingCheck::Installed {
        port: &owner,
        grant: &grant,
    };
    let checks = SourceBindingChecks {
        machines,
        filament: BindingCheck::Omitted,
    };
    let permission = Administration::hold(authority, &workshop.admin, checks)
        .await
        .unwrap();
    let version = SourceVersion {
        revision: Uuid::from_u128(81).into(),
        ..source()
    };
    let next = registration(device.sensor.clone(), version, 99);
    let change = device
        .adapter
        .prepare(permission, Some(source()), next, device.node.connection(9))
        .await;
    assert_eq!(change.unwrap_err(), DeviceError::BindingChanged);

    for (presence, expected) in [
        (Ok(BindingPresence::Bound), DeviceError::BindingChanged),
        (Err(BindingReadError::Unavailable), DeviceError::Unavailable),
    ] {
        owner.presence = presence;
        let checks = SourceBindingChecks {
            machines: BindingCheck::Omitted,
            filament: BindingCheck::Installed {
                port: &owner,
                grant: &grant,
            },
        };
        let permission = Administration::hold(authority, &workshop.admin, checks)
            .await
            .unwrap();
        assert_eq!(
            device
                .adapter
                .prepare_removal(permission, source())
                .await
                .unwrap_err(),
            expected
        );
        assert_eq!(
            workshop.read().await.unwrap().unwrap().sample.evidence(),
            watts(42.0)
        );
    }
}
