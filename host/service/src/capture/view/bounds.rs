//! A graph-only release does not offer or preview a print prefix.

use prism3d_contracts::observations::capture_v1::{Purpose, retention};
use serde::Serialize;

use super::Offer;

#[derive(Serialize)]
pub(super) struct Bounds {
    graph: retention::Graph,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_event: Option<retention::Window>,
}

impl Bounds {
    pub(super) fn new(value: retention::Effective, offer: Offer) -> Self {
        Self {
            graph: value.graph,
            pre_event: offer.purpose(Purpose::PreEvent).then_some(value.pre_event),
        }
    }
}

#[derive(Serialize)]
pub(super) struct BoundsChange {
    before: Bounds,
    after: Bounds,
}

impl BoundsChange {
    pub(super) fn new(change: retention::Change, offer: Offer) -> Self {
        Self {
            before: Bounds::new(change.before, offer),
            after: Bounds::new(change.after, offer),
        }
    }
}
