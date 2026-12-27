//! A connection whose authorization and source may share one Host fence.

use std::sync::Arc;

use super::{Authority, Catalog, Endpoint, Operation, PermissionHold, Provider, SourceHold};
use crate::host::identity_v1::{Action, Admission, Caller};

/// A single release-wired connection, not an operation exposed to an app.
pub trait DeviceHost: Send + Sync {
    /// Probe outside the caller's permission fence.
    fn discover(&self) -> Operation<'_, Option<Catalog>>;

    /// Verify the caller and retain its grant. The session must also guard
    /// detach, for which the port will never ask for a source.
    fn begin<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, DeviceSession>;
}

/// A permission fence that can additionally lock one source. The port
/// retains both holds until the edit, read or command has finished.
pub trait SourceSession: Send {
    /// Use the existing authorization reservation, without discovery I/O.
    /// Never release the permission fence on a successful acquisition.
    fn acquire(&mut self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>>;
}

/// A verified admission and its operation-local permission fence.
#[must_use]
pub struct DeviceSession {
    pub(super) admission: Admission,
    pub(super) guard: Box<dyn SourceSession>,
}

impl DeviceSession {
    /// Pair an admission with the guard that established it.
    pub fn new(admission: Admission, guard: impl SourceSession + 'static) -> Self {
        Self {
            admission,
            guard: Box::new(guard),
        }
    }

    pub(super) fn into_permission(self) -> PermissionHold {
        PermissionHold::from_guard(self.admission, self.guard)
    }
}

/// Independent adapters (for example HTTP plugs) need no Host transaction
/// to acquire their own source fence.
pub(super) struct Independent {
    pub authority: Arc<dyn Authority>,
    pub provider: Arc<dyn Provider>,
}

struct IndependentSession {
    _permission: PermissionHold,
    provider: Arc<dyn Provider>,
}

impl DeviceHost for Independent {
    fn discover(&self) -> Operation<'_, Option<Catalog>> {
        self.provider.discover()
    }

    fn begin<'a>(&'a self, caller: &'a Caller, action: Action) -> Operation<'a, DeviceSession> {
        Box::pin(async move {
            let permission = self.authority.hold(caller, action).await?;
            Ok(DeviceSession::new(
                permission.admission,
                IndependentSession {
                    _permission: permission,
                    provider: self.provider.clone(),
                },
            ))
        })
    }
}

impl SourceSession for IndependentSession {
    fn acquire(&mut self, endpoint: Endpoint) -> Operation<'_, Box<dyn SourceHold>> {
        self.provider.hold(endpoint)
    }
}
