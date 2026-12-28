//! A dedicated Automations registration on the domain's device assignments.
//! No discovery, live device access, switch commands or graph grants.

use std::sync::Arc;

use super::{BindingKey, BindingOwner, Capability, DeviceError};
use crate::{
    automations_v1::{Binding as Revision, Metric, ReadingCondition, Resource as Target, Trigger},
    binding::Binding,
    host::{
        automation_access_v1::{AdminHold, Profile, RunHold},
        identity_v1::Admission,
    },
    observations::measurements_v1::{
        BindingScope, HistoryAccess, HistoryGrant, HistoryIssuer, ReadError, ReadPurpose, Resource,
        ResourceOwner, bind_reader,
    },
};

/// Release-local permission to request an assignment from this owner.
pub struct Grant(Binding);

/// Request-scoped authority for interactive reads from this registration.
/// Automations retains the underlying Host hold throughout the request.
pub struct Administration {
    registration: Binding,
    profile: Profile,
}

impl Grant {
    /// Bind the release's interactive adapter to the live Host decision.
    #[must_use]
    pub fn admin(&self, hold: &AdminHold) -> Administration {
        Administration {
            registration: self.0.clone(),
            profile: hold.profile(),
        }
    }
}

/// A run is restricted to its original inputs; it is not an Admin session.
#[derive(Clone, Copy)]
pub enum Caller<'a> {
    Interactive(&'a Administration),
    Background(&'a Grant, &'a RunHold),
}

impl BindingKey {
    /// Select a device role, not an arbitrary producer series or graph key.
    #[must_use]
    pub fn reading(trigger: Trigger) -> Option<Self> {
        let Trigger::Reading {
            resource,
            binding,
            metric,
            ..
        } = trigger
        else {
            return None;
        };
        Some(Self::sensor(resource, binding, metric))
    }

    /// Exact second input approved with the trigger, not a second trigger.
    #[must_use]
    pub fn condition(condition: ReadingCondition) -> Self {
        Self::sensor(condition.resource, condition.binding, condition.metric)
    }

    fn selected_by(self, hold: &RunHold) -> bool {
        let rule = hold.status().rule;
        Self::reading(rule.trigger) == Some(self)
            || rule.condition.map(Self::condition) == Some(self)
    }

    fn sensor(resource: Target, binding: Revision, metric: Metric) -> Self {
        Self {
            resource: match resource {
                Target::Printer(id) => Resource::Machine(id.0.into()),
                Target::Location(id) => Resource::Place(id.0.into()),
            },
            revision: binding.0.into(),
            capability: match metric {
                Metric::Celsius => Capability::Temperature,
                Metric::HumidityPercent => Capability::RelativeHumidity,
                Metric::Watts => Capability::Power,
                Metric::KilowattHours => Capability::Energy,
            },
        }
    }

    /// Test the resource, immutable assignment revision and measurement
    /// kind before using the full scope supplied by the owner.
    #[must_use]
    pub fn matches(self, scope: BindingScope) -> bool {
        scope.resource == self.resource
            && scope.revision == self.revision
            && self.capability.measurement() == Some(scope.series.capability)
    }
}

/// Owner operation, registered separately for Machines and Filament.
pub struct Bindings {
    registration: Binding,
    owner: ResourceOwner,
    bindings: Arc<dyn BindingOwner>,
    issuer: HistoryIssuer,
}

/// Register the same assignment callback used by the owner's device port.
/// Give only the matching verifier to Observations.
#[must_use]
pub fn bind(
    owner: ResourceOwner,
    bindings: Arc<dyn BindingOwner>,
) -> (Grant, Bindings, HistoryAccess) {
    let registration = Binding::new();
    let (issuer, access) = bind_reader(owner);
    (
        Grant(registration.clone()),
        Bindings {
            registration,
            owner,
            bindings,
            issuer,
        },
        access,
    )
}

/// One checked open assignment. Retain the independent Host and binding
/// fences for its entire lifetime, not the owner's SQL transaction.
pub struct Assignment<'a> {
    issuer: &'a HistoryIssuer,
    scope: BindingScope,
}

impl Bindings {
    /// Resolve under a verified Host hold and independent exclusion of
    /// resource, assignment and source changes. Never grant by series ID.
    /// # Errors
    /// Rejects a foreign registration, owner, hidden or changed assignment.
    pub async fn resolve(
        &self,
        caller: Caller<'_>,
        key: BindingKey,
    ) -> Result<Assignment<'_>, DeviceError> {
        let (registration, profile) = match caller {
            Caller::Interactive(admin) => (&admin.registration, admin.profile),
            Caller::Background(grant, hold) => {
                if !key.selected_by(hold) {
                    return Err(DeviceError::Forbidden);
                }
                (&grant.0, hold.profile())
            }
        };
        if !self.registration.matches(registration)
            || !matches!(
                (self.owner, key.resource),
                (ResourceOwner::Machines, Resource::Machine(_))
                    | (ResourceOwner::Filament, Resource::Place(_))
            )
        {
            return Err(DeviceError::Forbidden);
        }
        let caller = Admission::Profile(profile.0.into());
        // The domain can reserve a SQLite writer. Release that short lock
        // before consulting any peer, including Observations.
        let row = self.bindings.hold(caller, key).await?.current;
        if row.key() != key || row.until.is_some() {
            return Err(DeviceError::BindingChanged);
        }
        Ok(Assignment {
            issuer: &self.issuer,
            scope: row.scope().ok_or(DeviceError::Unsupported)?,
        })
    }
}

impl Assignment<'_> {
    /// Exact interval and series the release must match against capture.
    #[must_use]
    pub fn scope(&self) -> BindingScope {
        self.scope
    }

    /// Issue a fresh proof for one owner read within this attempt.
    /// # Errors
    /// Rejects a mismatched owner or invalid interval.
    pub fn recovery(&self) -> Result<HistoryGrant, ReadError> {
        self.issuer.issue(self.scope, ReadPurpose::Recovery)
    }
}
