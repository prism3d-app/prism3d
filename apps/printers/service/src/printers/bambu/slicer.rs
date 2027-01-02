//! What the slicer planned a Bambu job to use, and which AMS position or external holder feeds each
//! of its filaments (#12).
//!
//! Each `filament` of the plate in `Metadata/slice_info.config` can report grams (`used_g`)
//! and meters of input filament (`used_m`).
//! A filament's `id` counts the project's filaments from 1. The printer's report says which spot
//! feeds each in `print.mapping`: one value for each project filament, in that order, written as
//! `unit << 8 | tray`, with `0xFFFF` for a filament the plate does not use and units 254 and 255
//! for the external holders. A filament with no mapping value, or one naming a spot the report
//! does not list, feeds nowhere: nothing is guessed. The one exception is a printer with no AMS and
//! a single external holder, which can only feed from that holder.

use serde_json::Value;

use super::nozzle_routes::Layout;
use crate::printers::status::Feed;
use crate::printers::status::NozzlePlan;
use crate::printers::status::Position;
use crate::printers::status::PrinterStatus;

/// A value in `mapping` for a project filament the plate does not use.
const UNUSED: u64 = 0xFFFF;

/// The most grams one spot may be planned to feed. More is no real print, and would not fit what
/// the filament service stores.
const MAX_GRAMS: f64 = 100_000.0;
const MAX_METERS: f64 = 100_000.0;

/// The grams one job's plate planned for each project filament it uses, by the filament's id.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Planned {
    pub job: String,
    /// The printer's own id for the job, when it gave one.
    pub job_id: Option<String>,
    pub plate: u32,
    pub amounts: Amounts,
}

impl Planned {
    /// Whether this is the plan for the job `status` reports, on `plate`: the same name and plate,
    /// and the same printer's id for the job, so a reprint of the same file is another job.
    pub fn fits(&self, status: &PrinterStatus, plate: u32) -> bool {
        status.job_name.as_deref().map(str::trim) == Some(self.job.as_str())
            && status.job_id == self.job_id
            && plate == self.plate
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Amounts {
    filaments: Vec<FilamentAmount>,
    complete: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct FilamentAmount {
    id: u32,
    grams: f64,
    millimeters: Option<i64>,
}

impl FilamentAmount {
    /// An unused row is not a feed. A malformed used row makes the plan incomplete.
    fn read(node: roxmltree::Node<'_, '_>) -> Result<Option<Self>, ()> {
        let amount = |key| {
            node.attribute(key)
                .and_then(|text| text.trim().parse::<f64>().ok())
        };
        let grams = amount("used_g")
            .filter(|g| (0.0..=MAX_GRAMS).contains(g))
            .ok_or(())?;
        let meters = amount("used_m");
        if grams == 0.0 {
            return if meters.is_some_and(|m| m > 0.0) {
                Err(())
            } else {
                Ok(None)
            };
        }
        let id = node
            .attribute("id")
            .and_then(|text| text.trim().parse::<u32>().ok())
            .ok_or(())?;
        let millimeters = meters
            .filter(|m| *m > 0.0 && *m <= MAX_METERS)
            .and_then(|m| crate::numbers::truncated((m * 1_000.0).round()));
        Ok(Some(Self {
            id,
            grams,
            millimeters,
        }))
    }
}

/// The material planned for each filament on `plate`, from `slice_info.config`. A 3MF
/// with one plate is that plate whatever its number; with several, only the numbered one counts.
pub(super) fn planned(xml: &str, plate: u32) -> Option<Amounts> {
    let document = roxmltree::Document::parse(xml).ok()?;
    let plates: Vec<_> = document
        .descendants()
        .filter(|node| node.has_tag_name("plate"))
        .collect();
    let numbered = |node: &roxmltree::Node| {
        node.children().any(|child| {
            child.has_tag_name("metadata")
                && child.attribute("key") == Some("index")
                && child.attribute("value").and_then(|v| v.trim().parse().ok()) == Some(plate)
        })
    };
    let chosen = match plates.as_slice() {
        [only] => *only,
        several => *several.iter().find(|node| numbered(node))?,
    };
    let mut amounts = Amounts {
        filaments: Vec::new(),
        complete: true,
    };
    for node in chosen
        .children()
        .filter(|node| node.has_tag_name("filament"))
    {
        match FilamentAmount::read(node) {
            Ok(Some(filament)) => {
                amounts.complete &= filament.id != 0
                    && !amounts.filaments.iter().any(|seen| seen.id == filament.id);
                amounts.filaments.push(filament);
            }
            Ok(None) => {}
            // Inventory estimates can still use the other rows. Nozzle
            // totals require the whole plan, not a silently shortened one.
            Err(()) => amounts.complete = false,
        }
    }
    Some(amounts)
}

/// Puts on `status` the spots that feed its job, when `planned` is for that job and plate.
pub(super) fn attach(
    status: &mut PrinterStatus,
    print: &Value,
    plate: u32,
    planned: &Planned,
    layout: Option<Layout>,
) {
    if !planned.fits(status, plate) {
        return;
    }
    let Some(readings) = status.readings.as_mut() else {
        return;
    };
    let positions = readings.positions.as_deref().unwrap_or_default();
    let (feeds, complete) = feeds(print, positions, &planned.amounts.filaments);
    if planned.job_id.is_some() {
        readings.nozzle_plan = Some(routed_plan(
            layout,
            &feeds,
            complete && planned.amounts.complete,
        ));
    }
    readings.feeds = feeds.into_iter().map(|f| f.feed).collect();
}

fn routed_plan(layout: Option<Layout>, feeds: &[MappedFeed], complete: bool) -> NozzlePlan {
    let Some(layout) = layout.filter(|_| complete && !feeds.is_empty()) else {
        return NozzlePlan::Unresolved;
    };
    let mut routed: Vec<_> = feeds
        .iter()
        .filter_map(|feed| layout.route(&feed.feed, feed.millimeters))
        .collect();
    routed.sort_by(|a, b| (&a.holder, a.position).cmp(&(&b.holder, b.position)));
    if routed.is_empty() {
        NozzlePlan::Unresolved
    } else if routed.len() == feeds.len() {
        NozzlePlan::Routed(routed)
    } else {
        NozzlePlan::PartiallyRouted(routed)
    }
}

struct MappedFeed {
    feed: Feed,
    millimeters: Option<i64>,
}

/// Each spot that feeds a planned filament, with the combined amounts planned from it.
fn feeds(
    print: &Value,
    positions: &[Position],
    planned: &[FilamentAmount],
) -> (Vec<MappedFeed>, bool) {
    let mapping = print.get("mapping").and_then(Value::as_array);
    let mut feeds: Vec<MappedFeed> = Vec::new();
    let mut complete = true;
    for &FilamentAmount {
        id,
        grams,
        millimeters,
    } in planned
    {
        let spot = match mapping {
            Some(mapping) => mapped(mapping, id, positions),
            None => only_holder(positions, planned.len()),
        };
        let Some(spot) = spot else {
            complete = false;
            continue;
        };
        complete &= positions
            .iter()
            .filter(|p| p.holder == spot.holder && p.position == spot.position)
            .take(2)
            .count()
            == 1;
        match feeds
            .iter_mut()
            .find(|f| f.feed.holder == spot.holder && f.feed.position == spot.position)
        {
            Some(f) => {
                f.feed.grams += grams;
                f.millimeters = f
                    .millimeters
                    .zip(millimeters)
                    .and_then(|(a, b)| a.checked_add(b));
            }
            None => feeds.push(MappedFeed {
                feed: Feed {
                    holder: spot.holder.clone(),
                    position: spot.position,
                    grams,
                },
                millimeters,
            }),
        }
    }
    feeds.retain(|feed| {
        let valid = feed.feed.grams <= MAX_GRAMS;
        complete &= valid;
        valid
    });
    (feeds, complete)
}

/// The spot the mapping names for the project filament `id`.
fn mapped<'a>(mapping: &[Value], id: u32, positions: &'a [Position]) -> Option<&'a Position> {
    let index = usize::try_from(id.checked_sub(1)?).ok()?;
    let value = match mapping.get(index)? {
        Value::Number(number) => number.as_u64()?,
        Value::String(text) => text.trim().parse().ok()?,
        _ => return None,
    };
    if value >= UNUSED {
        return None;
    }
    let (unit, tray) = (value >> 8, value & 0xFF);
    if matches!(unit, 254 | 255) {
        let key = format!("external:{unit}");
        let externals: Vec<&Position> = positions.iter().filter(|p| p.unit_id.is_none()).collect();
        return match externals.as_slice() {
            [one] if one.holder == "external" => Some(*one),
            several => several.iter().copied().find(|p| p.holder == key),
        };
    }
    positions.iter().find(|p| {
        p.unit_id.and_then(|unit| u64::try_from(unit).ok()) == Some(unit)
            && u64::try_from(p.position).ok() == Some(tray + 1)
    })
}

/// A printer with no AMS and one external holder feeds a plate of one filament from that holder.
fn only_holder(positions: &[Position], filament_count: usize) -> Option<&Position> {
    if filament_count != 1 || positions.iter().any(|p| p.unit_id.is_some()) {
        return None;
    }
    match positions {
        [only] => Some(only),
        _ => None,
    }
}

#[cfg(test)]
#[path = "slicer_tests.rs"]
mod tests;
