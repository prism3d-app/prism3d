use chrono::{DateTime, Utc};

use super::{
    Capability, DeviceError, DeviceGrant, Devices, Endpoint, PermissionHold, SourceHold, Target,
};
use crate::host::identity_v1::Caller;
use crate::observations::measurements_v1::{BindingRevision, BindingScope, Resource};

/// Which revision of a domain-owned role the caller saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BindingKey {
    pub resource: Resource,
    pub capability: Capability,
    pub revision: BindingRevision,
}

/// An interval owned by Machines or Filament. Only an open one is current.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Assignment {
    pub resource: Resource,
    pub revision: BindingRevision,
    pub endpoint: Endpoint,
    pub from: DateTime<Utc>,
    pub until: Option<DateTime<Utc>>,
}

impl Assignment {
    /// The binding precondition, not a read or command grant.
    #[must_use]
    pub fn key(self) -> BindingKey {
        BindingKey {
            resource: self.resource,
            capability: self.endpoint.channel.capability,
            revision: self.revision,
        }
    }

    /// Exact upper bound for a measurement grant. The owner must still
    /// establish current permission, purpose and authorized history.
    #[must_use]
    pub fn scope(self) -> Option<BindingScope> {
        Some(BindingScope {
            resource: self.resource,
            revision: self.revision,
            series: self.endpoint.series()?,
            from: self.from,
            until: self.until,
        })
    }
}

/// Explicit create, replace or detach of a single role. `None` for expected
/// requires an empty role. Detaching a dormant binding needs no live provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BindingEdit {
    pub resource: Resource,
    pub capability: Capability,
    pub expected: Option<BindingRevision>,
    pub selection: Option<Target>,
}

/// Save both sides together, including when reselecting the same channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Transition {
    pub closed: Option<Assignment>,
    pub opened: Option<Assignment>,
}

/// Host fences acquired before the owner locks its resource. Not authority
/// to skip local resource policy, exclusivity or compare-and-set.
#[must_use = "retain through the domain commit or rollback, even on cancellation"]
pub struct EditHold {
    edits: Vec<BindingEdit>,
    _permission: PermissionHold,
    _source: Option<Box<dyn SourceHold>>,
}

impl Devices {
    /// Check Admin authority for listing or detaching dormant local links.
    ///
    /// # Errors
    /// Refuses foreign registrations and missing or lost grants.
    pub async fn hold_admin(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
    ) -> Result<PermissionHold, DeviceError> {
        self.authorize(grant)?;
        Ok(self.admin(caller).await?.into_permission())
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
        self.hold_edits(grant, caller, vec![edit]).await
    }

    /// Lock all roles of one reviewed selection once. A second independent
    /// acquisition would wait on our own SQLite writer and registry lock.
    ///
    /// # Errors
    /// Refuses mixed resources, duplicate roles, stale or mixed targets.
    pub async fn hold_edits(
        &self,
        grant: &DeviceGrant,
        caller: &Caller,
        edits: Vec<BindingEdit>,
    ) -> Result<EditHold, DeviceError> {
        self.authorize(grant)?;
        let first = edits.first().ok_or(DeviceError::Unsupported)?;
        let mut seen = std::collections::HashSet::new();
        for edit in &edits {
            self.check_owner(edit.resource, edit.capability)?;
            if edit.resource != first.resource || !seen.insert(edit.capability) {
                return Err(DeviceError::Ambiguous);
            }
            if edit
                .selection
                .is_some_and(|t| t.endpoint.channel.capability != edit.capability)
            {
                return Err(DeviceError::Unsupported);
            }
        }
        let mut permission = self.admin(caller).await?;
        let source = if let Some(target) = edits.iter().find_map(|edit| edit.selection) {
            let source = permission.guard.acquire(target.endpoint).await?;
            for selection in edits.iter().filter_map(|edit| edit.selection) {
                source.catalog().verify(selection)?;
            }
            if edits
                .iter()
                .filter_map(|edit| edit.selection)
                .any(|selection| {
                    selection.endpoint.channel.device != target.endpoint.channel.device
                })
            {
                return Err(DeviceError::SourceChanged);
            }
            Some(source)
        } else {
            None
        };
        Ok(EditHold {
            edits,
            _permission: permission.into_permission(),
            _source: source,
        })
    }
}

impl EditHold {
    /// Roles covered by this hold, in the original request order.
    #[must_use]
    pub fn edits(&self) -> &[BindingEdit] {
        &self.edits
    }

    /// Compare the locked owner row and compute the interval change. Supply
    /// a never-reused owner revision for a new interval, none for a detach.
    ///
    /// # Errors
    /// Rejects a stale, missing or closed row, an inverted/empty interval
    /// or an inappropriate revision for the operation.
    pub fn transition(
        &self,
        current: Option<Assignment>,
        at: DateTime<Utc>,
        revision: Option<BindingRevision>,
    ) -> Result<Transition, DeviceError> {
        let [edit] = self.edits.as_slice() else {
            return Err(DeviceError::Ambiguous);
        };
        self.transition_for(edit.capability, current, at, revision)
    }

    /// Apply one of the reviewed roles under the shared source fence.
    ///
    /// # Errors
    /// Rejects an unreviewed role or any failed transition precondition.
    pub fn transition_for(
        &self,
        capability: Capability,
        current: Option<Assignment>,
        at: DateTime<Utc>,
        revision: Option<BindingRevision>,
    ) -> Result<Transition, DeviceError> {
        let edit = self
            .edits
            .iter()
            .find(|e| e.capability == capability)
            .ok_or(DeviceError::Unsupported)?;
        let expected = edit.expected.map(|revision| BindingKey {
            resource: edit.resource,
            capability: edit.capability,
            revision,
        });
        if current.map(Assignment::key) != expected
            || current.is_some_and(|row| row.until.is_some() || at <= row.from)
        {
            return Err(DeviceError::BindingChanged);
        }
        let opened = match (edit.selection, revision) {
            (Some(target), Some(revision)) if Some(revision) != edit.expected => Some(Assignment {
                resource: edit.resource,
                revision,
                endpoint: target.endpoint,
                from: at,
                until: None,
            }),
            (None, None) if current.is_some() => None,
            _ => return Err(DeviceError::BindingChanged),
        };
        Ok(Transition {
            closed: current.map(|row| Assignment {
                until: Some(at),
                ..row
            }),
            opened,
        })
    }
}
