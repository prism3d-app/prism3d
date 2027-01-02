//! Connect each routed length to the exact fact emitted for that feed.

use super::{Continuity, Outcome, SlotUsage, State};
use crate::printers::status::{NozzleFeed, NozzlePath, NozzlePlan};
use crate::printers::usage::{FactLength, NozzleLengths};

impl State {
    pub(in crate::printers::usage) fn nozzle_lengths(&self) -> Vec<NozzleLengths> {
        let (feeds, all_routed) = match &self.nozzle_plan {
            Some(NozzlePlan::Routed(feeds)) => (feeds, true),
            Some(NozzlePlan::PartiallyRouted(feeds)) => (feeds, false),
            _ => return Vec::new(),
        };
        if self.outcome != Outcome::Finished {
            return Vec::new();
        }
        let extra_usage = self
            .slots
            .iter()
            .any(|slot| slot.measured && !feeds.iter().any(|feed| slot.is_feed(feed)));
        [
            NozzlePath::Only,
            NozzlePath::BambuRight,
            NozzlePath::BambuLeft,
        ]
        .into_iter()
        .filter_map(|path| {
            let mut complete = all_routed && !extra_usage;
            let feeds: Vec<_> = feeds
                .iter()
                .filter(|feed| feed.path == path)
                .filter_map(|feed| {
                    let fact = self
                        .slots
                        .iter()
                        .find(|slot| slot.is_feed(feed))
                        .and_then(|slot| slot.wear_fact(feed));
                    complete &= fact.is_some();
                    fact
                })
                .collect();
            (!feeds.is_empty()).then_some(NozzleLengths {
                path,
                complete,
                feeds,
            })
        })
        .collect()
    }
}

impl SlotUsage {
    fn is_feed(&self, feed: &NozzleFeed) -> bool {
        self.spot.holder == feed.holder && u32::try_from(feed.position) == Ok(self.spot.slot)
    }

    fn wear_fact(&self, feed: &NozzleFeed) -> Option<FactLength> {
        // Never classify the whole planned use from the original spool after
        // it was replaced, or from a slot that had no opening observation.
        if self.continuity != Continuity::Original || self.plan_owner().is_none() {
            return None;
        }
        let planned_mg = NozzleFeed::quantize(self.plan?)?;
        (planned_mg == feed.milligrams).then_some(FactLength {
            fact: self.occupant_fact,
            millimeters: feed.millimeters?,
        })
    }
}
