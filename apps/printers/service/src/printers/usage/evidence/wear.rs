//! Connect a complete one-nozzle plan to the exact facts emitted for its usage.

use uuid::Uuid;

use super::{Continuity, Outcome, SlotUsage, State};
use crate::printers::status::{NozzleFeed, NozzlePlan};

impl State {
    pub(in crate::printers::usage) fn abrasive_facts(&self) -> Option<Vec<Uuid>> {
        let Some(NozzlePlan::Routed(feeds)) = &self.nozzle_plan else {
            return None;
        };
        let first = feeds.first()?;
        if self.outcome != Outcome::Finished
            || feeds.iter().any(|feed| feed.path != first.path)
            || self
                .slots
                .iter()
                .any(|slot| slot.measured && !feeds.iter().any(|feed| slot.is_feed(feed)))
        {
            return None;
        }
        feeds
            .iter()
            .map(|feed| {
                self.slots
                    .iter()
                    .find(|slot| slot.is_feed(feed))?
                    .wear_fact(feed)
            })
            .collect()
    }
}

impl SlotUsage {
    fn is_feed(&self, feed: &NozzleFeed) -> bool {
        self.spot.holder == feed.holder && u32::try_from(feed.position) == Ok(self.spot.slot)
    }

    fn wear_fact(&self, feed: &NozzleFeed) -> Option<Uuid> {
        // Never classify the whole planned use from the original spool after
        // it was replaced, or from a slot that had no opening observation.
        if self.continuity != Continuity::Original || self.plan_owner().is_none() {
            return None;
        }
        let planned_mg = NozzleFeed::quantize(self.plan?)?;
        (planned_mg == feed.milligrams).then_some(self.occupant_fact)
    }
}
