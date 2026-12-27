use chrono::{DateTime, Utc};

use super::{Capability, DeviceError, Endpoint, PermissionHold, SourceHold, Target};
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
    pub(super) edit: BindingEdit,
    pub(super) _permission: PermissionHold,
    pub(super) _source: Option<Box<dyn SourceHold>>,
}

impl EditHold {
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
        let edit = self.edit;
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
