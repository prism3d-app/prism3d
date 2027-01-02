//! Fixed feed routes, not the active extruder or an inference from a material label.

use serde_json::Value;

use super::device::bits;
use crate::printers::models::Model;
use crate::printers::status::{Feed, NozzleFeed, NozzlePath};

#[derive(Clone, Copy)]
pub(super) enum Layout {
    Single,
    DualExternal,
}

pub(super) fn layout(model: &Model, serial: Option<&str>, print: &Value) -> Option<Layout> {
    let serial = serial?;
    // These fixed layouts and serial prefixes are also used by Bambu Studio's
    // machine descriptions. No assumption from an absent/sparse heater list.
    let known = super::machine_prefix(model)?;
    if !serial.starts_with(known) {
        return None;
    }
    let extruders = print
        .pointer("/device/extruder/info")
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    let id = |entry: &Value| entry.get("id").and_then(bits);
    match (model.id, extruders) {
        ("bambu-h2s" | "bambu-p2s", None) => Some(Layout::Single),
        ("bambu-h2s" | "bambu-p2s", Some([only])) if id(only) == Some(0) => Some(Layout::Single),
        ("bambu-h2d" | "bambu-h2d-pro", Some([one, other]))
            if matches!(
                (id(one), id(other)),
                (Some(0), Some(1)) | (Some(1), Some(0))
            ) =>
        {
            Some(Layout::DualExternal)
        }
        _ => None,
    }
}

impl Layout {
    pub(super) fn route(self, feed: &Feed, millimeters: Option<i64>) -> Option<NozzleFeed> {
        // positions::externals identifies these channels by the reported wire ID,
        // never the order of vir_slot. AMS routing on dual heads is not known here.
        let path = match (self, feed.holder.as_str(), feed.position) {
            (Self::Single, _, _) => NozzlePath::Only,
            (Self::DualExternal, "external:255", 1) => NozzlePath::BambuRight,
            (Self::DualExternal, "external:254", 1) => NozzlePath::BambuLeft,
            _ => return None,
        };
        Some(NozzleFeed {
            path,
            holder: feed.holder.clone(),
            position: feed.position,
            milligrams: NozzleFeed::quantize(feed.grams)?,
            millimeters,
        })
    }
}
