use serde::{Deserialize, Serialize};

/// A proven route through the printer, independent of a display label.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NozzlePath {
    Only,
    BambuRight,
    BambuLeft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NozzleFeed {
    pub path: NozzlePath,
    pub holder: String,
    pub position: i32,
    pub milligrams: i64,
    pub millimeters: Option<i64>,
}

impl NozzleFeed {
    pub(in crate::printers) fn quantize(grams: f64) -> Option<i64> {
        crate::numbers::truncated((grams * 1_000.0).round())
    }
}

/// Kept with the job, not rebuilt from the printer's current configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NozzlePlan {
    Unresolved,
    Routed(Vec<NozzleFeed>),
    /// Known feeds from a plan that also uses routes we cannot identify.
    PartiallyRouted(Vec<NozzleFeed>),
}

impl NozzlePlan {
    /// A changed plan cannot establish what ran through a nozzle.
    pub(in crate::printers) fn retain(kept: &mut Option<Self>, observed: &Self) {
        match kept {
            None => *kept = Some(observed.clone()),
            Some(previous) if previous != observed => *previous = Self::Unresolved,
            Some(_) => {}
        }
    }

    pub(in crate::printers) fn milligrams(&self, path: NozzlePath) -> Option<i64> {
        let Self::Routed(feeds) = self else {
            return None;
        };
        let mut masses = feeds
            .iter()
            .filter(|feed| feed.path == path)
            .map(|feed| feed.milligrams);
        let first = masses.next()?;
        masses.try_fold(first, i64::checked_add)
    }
}
