//! Host authorization for one registered Automations owner. A durable
//! reference is neither a caller nor a permission to send.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    automations_v1::{Error, Mode, Operation, Revision, RuleId, Status},
    binding::Binding,
    host::identity_v1::Caller,
};

/// Version of the in-process interface.
pub const VERSION: u16 = 1;

/// Enabling Host profile, not a user-supplied actor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profile(pub Uuid);

/// Opaque equality token. Never reuse it after a grant or history change.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantRevision(pub Uuid);

/// The only Host grant information persisted with the rule revision.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Authority {
    pub profile: Profile,
    pub grant: GrantRevision,
}

/// Automations' process-local permission to ask this Host for a hold.
pub struct Grant(Binding);

/// Verifier kept by Host. Bind again on restart, never restore either half.
pub struct Verifier(Binding);

/// Create one pair for the release's Automations registration.
#[must_use]
pub fn bind() -> (Grant, Verifier) {
    let binding = Binding::new();
    (Grant(binding.clone()), Verifier(binding))
}

impl Verifier {
    /// Verify the registered owner before looking up a caller or profile.
    /// # Errors
    /// Rejects a grant from any other registration.
    pub fn authorize(&self, grant: &Grant) -> Result<(), Error> {
        self.0
            .matches(&grant.0)
            .then_some(())
            .ok_or(Error::Forbidden)
    }
}

// The owner allocates a new revision for every edit, including re-enabling.
// Scope the equality token to that immutable decision, not mutable progress.
fn record(profile: Profile, version: GrantRevision, id: RuleId, revision: Revision) -> Authority {
    let rule = Uuid::new_v5(&version.0, id.0.as_bytes());
    Authority {
        profile,
        grant: GrantRevision(Uuid::new_v5(&rule, revision.0.as_bytes())),
    }
}

/// Interactive Host grant. Keep it through disclosure or rule commit.
#[must_use]
pub struct AdminHold {
    profile: Profile,
    version: GrantRevision,
    _guard: Box<dyn Send + Sync>,
}

impl AdminHold {
    /// Wrap the current Admin's verified session and grant fence.
    pub fn from_guard(
        profile: Profile,
        version: GrantRevision,
        guard: impl Send + Sync + 'static,
    ) -> Self {
        Self {
            profile,
            version,
            _guard: Box::new(guard),
        }
    }

    /// Profile for independent owner access checks.
    #[must_use]
    pub fn profile(&self) -> Profile {
        self.profile
    }

    /// Record an equality token, never a login method or a reusable hold.
    #[must_use]
    pub fn record(&self, id: RuleId, revision: Revision) -> Authority {
        record(self.profile, self.version, id, revision)
    }
}

/// Background permission for one exact enabled revision, not an Admin
/// session. The resource, capture and destination owners must still agree.
#[must_use]
pub struct RunHold {
    profile: Profile,
    status: Status,
    _guard: Box<dyn Send + Sync>,
}

impl RunHold {
    /// Check the stored reference against the original profile's current
    /// grant while holding the actual revocation fence.
    /// # Errors
    /// Refuses disabled rules, changed grants and transferred revisions.
    pub fn verify(
        status: Status,
        saved: Authority,
        current: GrantRevision,
        guard: impl Send + Sync + 'static,
    ) -> Result<Self, Error> {
        if status.rule.mode != Mode::Enabled
            || saved != record(saved.profile, current, status.id, status.revision)
        {
            return Err(Error::Forbidden);
        }
        Ok(Self {
            profile: saved.profile,
            status,
            _guard: Box::new(guard),
        })
    }

    /// Exact revision whose input and destination must be authorized.
    #[must_use]
    pub fn status(&self) -> Status {
        self.status
    }

    /// Original enabler for owner-side resource checks.
    #[must_use]
    pub fn profile(&self) -> Profile {
        self.profile
    }
}

/// Bound Host decisions, separate from the domain's own resource checks.
pub trait Permissions: Send + Sync {
    /// Revalidate this audience, session, exact credential and Admin grant.
    /// # Errors
    /// Deny missing or stale access; verification outages are unavailable.
    fn administer<'a>(&'a self, grant: &'a Grant, caller: &'a Caller) -> Operation<'a, AdminHold>;

    /// Revalidate the original enabling grant, without a session or login.
    /// # Errors
    /// Refuse a missing, stale or unverifiable grant. Never substitute a new
    /// Admin or grant revision for the recorded one.
    fn background<'a>(
        &'a self,
        grant: &'a Grant,
        status: Status,
        saved: Authority,
    ) -> Operation<'a, RunHold>;
}
