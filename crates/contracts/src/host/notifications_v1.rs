//! Delivery to already configured destinations, never a general-purpose sender.

use std::pin::Pin;

use crate::binding::Binding;
use crate::ids::uuid_id;

/// Version of the in-process interface.
pub const VERSION: u16 = 1;

uuid_id!(
    /// Stable within the calling owner, including after restart.
    ActionId
);
uuid_id!(
    /// Opaque reference, not an address.
    DestinationId
);
uuid_id!(
    /// Any configuration change invalidates earlier selections.
    Revision
);

/// Exact destination selected by the owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Destination {
    pub id: DestinationId,
    pub revision: Revision,
}

/// Owner authorized by the release, not a field supplied in a delivery request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Caller {
    Machines,
    Storage,
}

/// Content authorized for this action. Storage has no text or attachment channel.
pub enum Content<'a> {
    /// Machines has already checked its policy and rendered the message.
    Printer(&'a str),
    LowSpace,
    StorageUnavailable,
}

/// A release-local capability. Never persist it as the action's identity.
pub struct Grant(Binding);

/// Retained by Host for this one registration.
pub struct Access {
    binding: Binding,
    caller: Caller,
}

/// Make one pair per caller at release composition, never per request.
#[must_use]
pub fn bind(caller: Caller) -> (Grant, Access) {
    let binding = Binding::new();
    (Grant(binding.clone()), Access { binding, caller })
}

impl Access {
    /// Identify an installed caller without revealing any destination state.
    ///
    /// # Errors
    /// Rejects grants for other registrations, even from the same owner.
    pub fn authorize(&self, grant: &Grant) -> Result<Caller, Error> {
        self.binding
            .matches(&grant.0)
            .then_some(self.caller)
            .ok_or(Error::Forbidden)
    }
}

/// An attempt may be in flight or its reply lost. Neither authorizes another send.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Receipt {
    /// Provider acceptance, not proof the notification was seen.
    Delivered,
    /// Known non-delivery.
    Failed,
    Uncertain,
}

/// Refusals reveal neither private content nor connection details.
#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum Error {
    #[error("notification outside the caller's scope")]
    Forbidden,
    #[error("invalid message")]
    Invalid,
    #[error("destination disabled")]
    Disabled,
    #[error("destination missing or changed")]
    Changed,
    /// No send occurred. Never remove existing evidence to make room.
    #[error("notification receipt ledger is full")]
    LedgerFull,
    #[error("Host cannot verify delivery state")]
    Unavailable,
}

/// An asynchronous Host operation with a bounded, sanitized result.
pub type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// Only for registered background consumers. Never hold a machine session,
/// Storage admission, a snapshot fence or a database writer while waiting.
pub trait Notifications: Send + Sync {
    /// List the enabled references, without addresses or credentials.
    fn destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>>;

    /// Send at most once per caller, stable action and destination ID. Supply
    /// the same content and revision on replay. A new revision cannot bypass
    /// an existing receipt. Reconcile interrupted calls with `receipt`.
    fn deliver<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        content: Content<'a>,
    ) -> Operation<'a, Receipt>;

    /// Reconcile even after disabling or removing the destination. Absence
    /// alone does not authorize a new action, particularly after restore.
    fn receipt<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
    ) -> Operation<'a, Option<Receipt>>;
}
