use std::sync::Arc;

use chrono::{DateTime, Utc};

use super::{
    Assignment, BindingEdit, BindingKey, BoundReading, Capability, Catalog, DeviceError,
    DeviceHost, DeviceSession, EditHold, Endpoint, Freshness, Operation, Sample, SwitchState,
    Target, session::Independent,
};
use crate::{
    binding::Binding,
    host::identity_v1::{Action, Admission, Caller, IdentityError},
    observations::measurements_v1::{Resource, ResourceOwner},
};

/// Host-side guard excluding revocation for the bounded operation.
#[must_use = "retain until commit, disclosure or command completion"]
pub struct PermissionHold {
    pub(super) admission: Admission,
    _guard: Box<dyn Send>,
}

impl PermissionHold {
    /// Wrap the actual Host writer fence, not an earlier identity decision.
    pub fn from_guard(admission: Admission, guard: impl Send + 'static) -> Self {
        Self {
            admission,
            _guard: Box::new(guard),
        }
    }
}

/// Host verifies the original request for this consumer audience.
pub trait Authority: Send + Sync {
    /// Recheck admission, expiry and action under the Host permission fence.
    /// Refuse if authority cannot remain valid through the bounded operation.
    ///
    /// # Errors
    /// Returns the current `IdentityError` or `Unavailable` for a missing fence.
    fn hold<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, PermissionHold>;
}

/// Trusted Host adapter for one connection. Never pass it to a domain.
pub trait Provider: Send + Sync {
    /// Perform bounded discovery. Healthy unconfigured means no provider
    /// request and `None`; an unreachable configured source is an error.
    ///
    /// # Errors
    /// Refuses unverifiable, changed or ambiguous discovery.
    fn discover(&self) -> Operation<'_, Option<Catalog>>;

    /// Lock the authoritative source configuration and channel registry.
    /// Snapshot locally, without discovery I/O. Preserve offline channels.
    ///
    /// # Errors
    /// Refuses a removed source, ambiguous identity or unavailable fence.
    fn hold(&self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>>;
}

/// Owned source fence shared with replacement, removal and credential rotation.
pub trait SourceHold: Send + 'static {
    /// Current source and generation, not the cached discovery response.
    fn catalog(&self) -> &Catalog;

    /// Snapshot of this channel, including an explicit outage on disconnect.
    fn latest(&self) -> Option<Sample>;

    /// Read-time clock for freshness, not the timestamp of the last report.
    fn now(&self) -> DateTime<Utc>;

    /// Keep the verified configuration fixed through a measurement commit.
    /// Adapters may release live slots, never the replacement/rotation fence.
    fn into_publication(self: Box<Self>) -> Box<dyn Send> {
        Box::new(self)
    }

    /// Immediately reverify current authenticated device ownership, exact
    /// switch and freshness before one bounded send. No retries. Retain
    /// all fences through acknowledgement or an uncertain completion.
    ///
    /// # Errors
    /// Refuse before sending if any check cannot be established. Once a
    /// send is possible return `Uncertain` rather than a pre-send error.
    fn set_switch<'a>(self: Box<Self>, command: SwitchCommand<'a>) -> Operation<'a, SwitchOutcome>;
}

/// One non-cloneable request tied to the live Admin and Machines guards.
/// A publisher holding the source to submit a measurement cannot mint one.
///
/// ```compile_fail
/// use prism3d_contracts::host::devices_v1::{SwitchCommand, SwitchState, Target};
/// fn command(target: Target) -> SwitchCommand<'static> {
///     (target, SwitchState::On).into()
/// }
/// ```
pub struct SwitchCommand<'a> {
    target: Target,
    state: SwitchState,
    _permission: &'a mut PermissionHold,
    _binding: &'a mut BindingHold,
}

impl SwitchCommand<'_> {
    /// Consume for one final ownership check and handoff on the held connection.
    #[must_use]
    pub fn into_parts(self) -> (Target, SwitchState) {
        (self.target, self.state)
    }

    /// Transfer both operation guards to a bounded handoff that can outlive
    /// its caller. Keep the returned token and the source hold together until
    /// acknowledgement or uncertain completion. The token cannot authorize
    /// another command.
    #[must_use]
    pub fn into_fenced_parts(self) -> (Target, SwitchState, impl Send + use<>) {
        // This consumes the only command. The caller's borrowed holds are
        // about to be dropped and must not release the underlying fences.
        let binding = std::mem::replace(&mut self._binding._guard, Box::new(()));
        let permission = std::mem::replace(&mut self._permission._guard, Box::new(()));
        (self.target, self.state, (binding, permission))
    }
}

/// No outcome updates observed switch state or authorizes replay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchOutcome {
    Acknowledged,
    Uncertain,
}

/// Only Machines can establish exclusive control of the dedicated outlet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outlet {
    ReadOnly,
    Exclusive,
}

/// Domain-held assignment and local access, including outlet exclusivity.
#[must_use = "retain the domain fence through disclosure or command completion"]
pub struct BindingHold {
    current: Assignment,
    outlet: Outlet,
    _guard: Box<dyn Send>,
}

impl BindingHold {
    /// Wrap the authoritative row and the owner lock protecting its predicates.
    pub fn new(current: Assignment, outlet: Outlet, guard: impl Send + 'static) -> Self {
        Self {
            current,
            outlet,
            _guard: Box::new(guard),
        }
    }
}

/// Internal callback to Machines or Filament, never the provider. Only the
/// registered port invokes it, with the current Host decision under its fence.
pub trait BindingOwner: Send + Sync {
    /// Check local visibility, ownership and the saved assignment under
    /// the owner's writer fence. Never call Host or the provider under it.
    ///
    /// # Errors
    /// Deny hidden resources before revealing binding state; refuse missing,
    /// retired or unverifiable assignments.
    fn hold(&self, admission: Admission, key: BindingKey) -> Operation<'_, BindingHold>;
}

/// One release-local domain registration. Not a human permission.
pub struct DeviceGrant(Binding);

/// The only port the release gives a consuming domain.
pub struct Devices {
    registration: Binding,
    owner: ResourceOwner,
    host: Arc<dyn DeviceHost>,
    bindings: Arc<dyn BindingOwner>,
}

/// Wire one consumer audience and binding owner to a Host connection.
#[must_use]
pub fn bind_devices(
    owner: ResourceOwner,
    authority: Arc<dyn Authority>,
    provider: Arc<dyn Provider>,
    bindings: Arc<dyn BindingOwner>,
) -> (DeviceGrant, Devices) {
    let host = Independent {
        authority,
        provider,
    };
    bind_device_host(owner, Arc::new(host), bindings)
}

/// Bind a connection that verifies authority and source in one session.
#[must_use]
pub fn bind_device_host(
    owner: ResourceOwner,
    host: Arc<dyn DeviceHost>,
    bindings: Arc<dyn BindingOwner>,
) -> (DeviceGrant, Devices) {
    let registration = Binding::new();
    (
        DeviceGrant(registration.clone()),
        Devices {
            registration,
            owner,
            host,
            bindings,
        },
    )
}

impl Devices {
    fn authorize(&self, grant: &DeviceGrant) -> Result<(), DeviceError> {
        if !self.registration.matches(&grant.0) {
            return Err(DeviceError::Forbidden);
        }
        Ok(())
    }

    fn check_owner(&self, resource: Resource, capability: Capability) -> Result<(), DeviceError> {
        match (self.owner, resource) {
            (ResourceOwner::Machines, Resource::Machine(_)) => Ok(()),
            (ResourceOwner::Filament, Resource::Place(_)) => {
                if capability == Capability::Switch {
                    return Err(DeviceError::Forbidden);
                }
                Ok(())
            }
            (ResourceOwner::Machines, Resource::Place(_))
            | (ResourceOwner::Filament, Resource::Machine(_)) => Err(DeviceError::Forbidden),
        }
    }

    async fn admin(&self, caller: &Caller) -> Result<DeviceSession, DeviceError> {
        let permission = self.host.begin(caller, Action::Administer).await?;
        if permission.admission == Admission::Guest {
            return Err(IdentityError::Forbidden.into());
        }
        Ok(permission)
    }

    /// Authorize owner-local reads such as the saved key and history scope
    /// through the same audience as live reads, without needing a provider.
    ///
    /// # Errors
    /// Refuses foreign registrations or lost workshop access.
    pub async fn hold_view(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
    ) -> Result<PermissionHold, DeviceError> {
        self.authorize(grant)?;
        let session = self.host.begin(caller, Action::ViewWorkshop).await?;
        Ok(session.into_permission())
    }

    /// Admin-only discovery. Do not hold a permission lock across the probe.
    ///
    /// # Errors
    /// Rejects foreign, denied and revoked callers and discovery failures.
    pub async fn discover(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
    ) -> Result<Option<Catalog>, DeviceError> {
        self.authorize(grant)?;
        drop(self.admin(caller).await?);
        let result = self.host.discover().await;
        let _permission = self.admin(caller).await?;
        result
    }

    /// Acquire the Admin and exact source fences before the local transaction.
    ///
    /// # Errors
    /// Rejects unauthorized edits, incorrect roles and stale discovery.
    pub async fn hold_edit(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
        edit: BindingEdit,
    ) -> Result<EditHold, DeviceError> {
        self.authorize(grant)?;
        self.check_owner(edit.resource, edit.capability)?;
        let mut permission = self.admin(caller).await?;
        let source = if let Some(selection) = edit.selection {
            if selection.endpoint.channel.capability != edit.capability {
                return Err(DeviceError::Unsupported);
            }
            let source = permission.guard.acquire(selection.endpoint).await?;
            source.catalog().verify(selection)?;
            Some(source)
        } else {
            None
        };
        Ok(EditHold {
            edit,
            _permission: permission.into_permission(),
            _source: source,
        })
    }

    async fn bound(
        &self,
        session: &mut DeviceSession,
        key: BindingKey,
    ) -> Result<(Box<dyn SourceHold>, BindingHold), DeviceError> {
        self.check_owner(key.resource, key.capability)?;
        // Check resource visibility before consulting the provider. Release
        // that first guard before locking in Host -> source -> domain order.
        let before = self.bindings.hold(session.admission, key).await?.current;
        if before.key() != key || before.until.is_some() {
            return Err(DeviceError::BindingChanged);
        }
        let source = session.guard.acquire(before.endpoint).await?;
        source.catalog().resolve(before.endpoint)?;
        let binding = self.bindings.hold(session.admission, key).await?;
        if binding.current != before || source.now() < before.from {
            return Err(DeviceError::BindingChanged);
        }
        Ok((source, binding))
    }

    /// Read only a visible binding's live evidence, never arbitrary entities.
    ///
    /// # Errors
    /// Refuses a lost permission, stale source or changed assignment.
    pub async fn current(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
        key: BindingKey,
    ) -> Result<Option<BoundReading>, DeviceError> {
        self.authorize(grant)?;
        let mut permission = self.host.begin(caller, Action::ViewWorkshop).await?;
        let (source, binding) = self.bound(&mut permission, key).await?;
        reading(&*source, binding.current)
    }

    /// Machines-only explicit outlet action against an exact reviewed target.
    ///
    /// # Errors
    /// Refuses a stale, unavailable, unverified, shared or unauthorized target.
    pub async fn set_switch(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
        key: BindingKey,
        target: Target,
        state: SwitchState,
    ) -> Result<SwitchOutcome, DeviceError> {
        self.authorize(grant)?;
        let mut permission = self.admin(caller).await?;
        if key.capability != Capability::Switch {
            return Err(DeviceError::Unsupported);
        }
        let (source, mut binding) = self.bound(&mut permission, key).await?;
        let mut permission = permission.into_permission();
        if binding.outlet != Outlet::Exclusive {
            return Err(DeviceError::Ambiguous);
        }
        let current = reading(&*source, binding.current)?.ok_or(DeviceError::NotFresh)?;
        if current.sample.target() != target {
            return Err(DeviceError::SourceChanged);
        }
        if current.freshness != Freshness::Fresh {
            return Err(DeviceError::NotFresh);
        }
        source
            .set_switch(SwitchCommand {
                target,
                state,
                _permission: &mut permission,
                _binding: &mut binding,
            })
            .await
    }
}

fn reading(
    source: &dyn SourceHold,
    binding: Assignment,
) -> Result<Option<BoundReading>, DeviceError> {
    let Some(sample) = source.latest() else {
        return Ok(None);
    };
    if sample.target() != source.catalog().resolve(binding.endpoint)? {
        return Err(DeviceError::SourceChanged);
    }
    if sample.observed_at() < binding.from {
        return Ok(None);
    }
    Ok(Some(BoundReading {
        binding: binding.key(),
        sample,
        freshness: sample.freshness(source.now()),
    }))
}
