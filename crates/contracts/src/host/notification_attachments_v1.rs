//! Machine-scoped delivery of an optional still through the shared Host sender.

use super::notifications_v1::{ActionId, Destination, Grant, Notifications, Operation, Receipt};

/// Version of the in-process attachment operation.
pub const VERSION: u16 = 1;

/// Maximum size of a supplied JPEG. Bound the still before handing it to Host.
pub const MAX_JPEG_BYTES: usize = 2 * 1024 * 1024;

/// Machines' decision for this exact destination revision and action.
pub enum Photo<'a> {
    /// The recipient has not opted in.
    Off,
    /// The recipient opted in, but Machines has no authorized still.
    Unavailable,
    /// The recipient opted in and Machines is authorized to send these JPEG bytes.
    OptedInJpeg(&'a [u8]),
}

impl<'a> Photo<'a> {
    /// Return opted-in bytes within the contract budget. Host still has to
    /// validate the JPEG itself before sending.
    #[must_use]
    pub fn bounded_jpeg(self) -> Option<&'a [u8]> {
        match self {
            Self::OptedInJpeg(bytes) if bytes.len() <= MAX_JPEG_BYTES => Some(bytes),
            Self::OptedInJpeg(_) | Self::Off | Self::Unavailable => None,
        }
    }
}

/// Only expose this extension to Machines. It shares the text port's grant,
/// action identity, destination revisions and receipt lookup.
pub trait Attachments: Notifications {
    /// Exact enabled hosted-ntfy destinations eligible for new photo consent.
    /// This is a configuration read, not a provider probe or delivery grant.
    fn photo_destinations<'a>(&'a self, grant: &'a Grant) -> Operation<'a, Vec<Destination>>;

    /// Attempt a notification with an optional photo. Before opting in, Machines
    /// must disclose that anyone with the ntfy file link can fetch the photo
    /// until ntfy expires it, regardless of topic access.
    ///
    /// Call outside machine sessions and owner transactions. Unsupported or
    /// unusable photos can become text before dispatch, never after a possible
    /// send. Reconcile at the original revision with `Notifications::receipt`;
    /// switching to the text operation does not authorize a second send.
    fn deliver_with_photo<'a>(
        &'a self,
        grant: &'a Grant,
        action: ActionId,
        destination: Destination,
        message: &'a str,
        photo: Photo<'a>,
    ) -> Operation<'a, Receipt>;
}
