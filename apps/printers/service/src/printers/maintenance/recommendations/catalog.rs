//! Published maintenance schedules, keyed only by exact printer model ID.

use PublishedUnit::{Hours, Months, Weeks};

/// The units understood by the catalog, before any reminder conversion.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishedUnit {
    Weeks,
    Months,
    Hours,
}

/// The manufacturer's bounds, with equal bounds for a single value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Published {
    pub(super) min: i32,
    pub(super) max: i32,
    pub(super) unit: PublishedUnit,
}

/// A scheduled task and the manufacturer page that supports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Recommendation {
    /// Persisted task identity; do not change this when the wording or cadence changes.
    pub(super) key: &'static str,
    pub(super) work: &'static str,
    pub(super) part: Option<&'static str>,
    pub(super) interval: Published,
    pub(super) maker: &'static str,
    pub(super) url: &'static str,
}

// Keep the model index and exact lookup in sync without ever using a family fallback.
macro_rules! model_index {
    ($($model:literal => $rows:ident),+ $(,)?) => {
        /// Returns only the tasks verified for this exact stored model ID.
        pub(super) fn for_model(model: &str) -> &'static [Recommendation] {
            match model {
                $($model => $rows,)+
                _ => &[],
            }
        }

        /// Returns the exact model IDs with at least one recommendation.
        pub(super) fn models() -> &'static [&'static str] {
            &[$($model),+]
        }
    };
}

model_index! {
    "snapmaker-u1" => U1,
    "prusa-core-one" => CORE_ONE,
    "prusa-core-one-l" => CORE_ONE_L,
    "prusa-mk4s" => MK4,
    "prusa-mk4" => MK4,
    "prusa-mini-plus" => MINI_PLUS,
    "prusa-xl" => XL,
    "bambu-x1c" => X1C,
    "bambu-x1" => X1_SERIES,
    "bambu-x1e" => X1_SERIES,
    "bambu-p1s" => P1S,
    "bambu-p1p" => P1_SERIES,
    "bambu-p2s" => P2S,
    "bambu-a1" => A1,
    "bambu-a1-mini" => A1_MINI,
    "bambu-h2d" => H2D,
    "bambu-h2s" => H2S,
    "bambu-h2c" => H2C,
    "bambu-h3c" => H3C,
}

const PRUSA: &str = "Prusa";
const SNAPMAKER: &str = "Snapmaker";
const BAMBU: &str = "Bambu Lab";

macro_rules! published {
    (every($value:literal, $unit:ident)) => {
        published!(range($value, $value, $unit))
    };
    (range($min:literal, $max:literal, $unit:ident)) => {
        Published {
            min: $min,
            max: $max,
            unit: $unit,
        }
    };
}

// Most articles support several rows. List the page once while retaining it on each row.
macro_rules! schedule {
    ($maker:expr, $url:expr; $($key:literal, $work:literal, $part:expr, $timing:ident $bounds:tt;)+ $(@ $extra:expr;)*) => {
        &[$(Recommendation {
            key: $key,
            work: $work,
            part: $part,
            interval: published!($timing $bounds),
            maker: $maker,
            url: $url,
        },)+ $($extra,)*]
    };
}

const U1: &[Recommendation] = schedule!(
    SNAPMAKER, "https://wiki.snapmaker.com/en/snapmaker_u1/troubleshooting/Core_Components_Maintenance_Guide#maintenance-overview";
    "service-linear-shafts", "Clean and lubricate the linear shafts", Some("Linear shafts and bearings"), every(1, Months);
    // The table's method also says lubrication, but its warning explicitly rules that out.
    "clean-x-carbon-rod", "Wipe the X-axis carbon rod", Some("X-axis carbon rod"), every(1, Months);
    "service-lead-screws", "Clean and lubricate the lead screws", Some("Lead screws and nuts"), every(3, Months);
    "service-steel-pins-and-balls", "Clean and lubricate the steel pins and balls", Some("Steel pins and balls"), every(3, Months);
    "inspect-timing-belts", "Check belt tension and clean the belts", Some("Timing belts"), every(1, Months);
    "clean-pogo-pins", "Clean the pogo pins", Some("Pogo pins"), range(4, 6, Months);
);

// Prusa publishes matching schedules on two separate, model-specific pages.
macro_rules! core_schedule {
    ($url:literal) => {
        schedule!(PRUSA, $url;
            "inspect-x-rail", "Inspect the X-axis rail for debris", Some("X-axis rail"), every(200, Hours);
            "lubricate-x-rail", "Lubricate the X-axis rail", Some("X-axis rail"), range(3, 6, Months);
            "service-y-rods", "Clean and lubricate the Y-axis rods", Some("Y-axis rods"), every(200, Hours);
            "inspect-timing-belts", "Check belt tension", Some("Timing belts"), every(200, Hours);
            "inspect-extruder-gears", "Check the drive gear for debris", Some("Nextruder"), every(200, Hours);
            "clean-panels", "Clean the enclosure panels", Some("Enclosure panels"), every(200, Hours);
            "inspect-electrical-connectors", "Check electrical connections", Some("Electrical connectors"), range(600, 800, Hours);
        )
    };
}

const CORE_ONE: &[Recommendation] =
    core_schedule!("https://help.prusa3d.com/article/regular-printer-maintenance-core-one_829710");
const CORE_ONE_L: &[Recommendation] = core_schedule!(
    "https://help.prusa3d.com/article/regular-printer-maintenance-core-one-l_970074"
);

// MK4/S is Prusa's notation for both MK4 and MK4S.
const MK4: &[Recommendation] = schedule!(
    PRUSA, "https://help.prusa3d.com/article/regular-printer-maintenance-mk4-s-mk3-9-s_419000";
    "service-smooth-rods", "Inspect, clean and lubricate the smooth rods", Some("Smooth rods"), every(200, Hours);
    "inspect-belt-pulleys", "Check belt pulleys for debris and loose screws", Some("Belt pulleys"), every(200, Hours);
    "inspect-timing-belts", "Check belt tension", Some("Timing belts"), every(200, Hours);
    "inspect-extruder-gears", "Check the drive gear for debris", Some("Nextruder"), every(200, Hours);
    "inspect-electrical-connectors", "Check electrical connections", Some("Electrical connectors"), range(600, 800, Hours);
);

const MINI_PLUS: &[Recommendation] = schedule!(
    PRUSA, "https://help.prusa3d.com/article/regular-maintenance-mini-mini_133222";
    // Prusa gives an approximate but numeric print-hour figure.
    "service-smooth-rods", "Clean and lubricate the smooth rods", Some("X, Y and Z smooth rods"), every(200, Hours);
);

const XL: &[Recommendation] = schedule!(
    PRUSA, "https://help.prusa3d.com/article/regular-printer-maintenance-xl_401237";
    // Prusa gives a general inspection range, not that range for each individual task.
    "inspect-printer", "Inspect printer components", None, range(200, 300, Hours);
    "lubricate-linear-rails", "Lubricate the linear rails", Some("Linear rails"), range(3, 6, Months);
    "lubricate-lead-screws", "Lubricate the Z-axis lead screws", Some("Z-axis lead screws"), every(500, Hours);
    "inspect-electronic-boards", "Visually inspect the circuit boards", Some("Circuit boards"), range(600, 800, Hours);
);

const X1_GUIDE: &str = "https://wiki.bambulab.com/en/x1/maintenance/basic-maintenance";
const P1_GUIDE: &str = "https://wiki.bambulab.com/en/p1/maintenance/p1p-maintenance";
const CARBON_FILTER_GUIDE: &str =
    "https://wiki.bambulab.com/en/x1/maintenance/replace-carbon-filter";

// Bambu's series guides both publish these cadences for the shared parts.
macro_rules! corexy_schedule {
    ($url:ident; $($extra:expr,)*) => {
        schedule!(BAMBU, $url;
            "inspect-x-carbon-rods", "Check the X-axis carbon rods for debris", Some("X-axis carbon rods"), every(1, Months);
            "inspect-y-z-linear-rods", "Check the Y- and Z-axis rods for debris", Some("Y- and Z-axis rods"), every(1, Months);
            "protect-y-z-linear-rods", "Apply rust protection to the Y- and Z-axis rods", Some("Y- and Z-axis rods"), every(3, Months);
            "lubricate-lead-screws", "Check and grease the Z-axis lead screws", Some("Z-axis lead screws"), every(3, Months);
            "inspect-cooling-fans", "Check cooling fans for debris", Some("Cooling fans"), every(1, Weeks);
            $(@ $extra;)*
        )
    };
}

const X1_EXTRUDER: Recommendation = Recommendation {
    key: "inspect-extruder-gears",
    work: "Check and clean the extruder gears",
    part: Some("Extruder gears"),
    interval: published!(every(1, Weeks)),
    maker: BAMBU,
    url: X1_GUIDE,
};
const CARBON_FILTER: Recommendation = Recommendation {
    key: "replace-chamber-filter",
    work: "Replace the chamber carbon filter",
    part: Some("Chamber carbon filter"),
    interval: published!(every(1440, Hours)),
    maker: BAMBU,
    url: CARBON_FILTER_GUIDE,
};
const X1_SERIES: &[Recommendation] = corexy_schedule!(X1_GUIDE; X1_EXTRUDER,);
const X1C: &[Recommendation] = corexy_schedule!(X1_GUIDE; X1_EXTRUDER, CARBON_FILTER,);
const P1_SERIES: &[Recommendation] = corexy_schedule!(P1_GUIDE;);
const P1S: &[Recommendation] = corexy_schedule!(P1_GUIDE; CARBON_FILTER,);

const P2S: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/p2s/maintenance/period-maintenance";
    "clean-chamber-camera", "Clean the chamber camera lens", Some("Chamber camera"), every(6, Months);
    @ Recommendation {
        url: "https://us.store.bambulab.com/products/printer-maintenance-kit",
        ..CARBON_FILTER
    };
);

const A1: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/a1/maintenance/basic-maintenance";
    "service-x-rail", "Clean and lubricate the X-axis rail", Some("X-axis rail"), every(1, Months);
    "service-y-rails", "Clean and lubricate the Y-axis rails", Some("Y-axis rails"), every(1, Months);
    "lubricate-lead-screws", "Grease the Z-axis lead screws", Some("Z-axis lead screws"), every(3, Months);
    "lubricate-x-idler", "Oil the X-axis idler pulley", Some("X-axis idler pulley"), every(3, Months);
    "lubricate-y-idler", "Oil the Y-axis idler pulley", Some("Y-axis idler pulley"), every(3, Months);
    "clean-part-cooling-fan", "Check and clean the part cooling fan", Some("Part cooling fan"), every(1, Weeks);
    "clean-hotend-cooling-fan", "Check and clean the hotend fan", Some("Hotend fan"), every(1, Weeks);
    "clean-hotend-heater", "Clean the hotend heater assembly", Some("Hotend heater"), every(1, Months);
);

const A1_MINI: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/a1-mini/maintenance/period-maintenance";
    "service-x-rail", "Clean and lubricate the X-axis rail", Some("X-axis rail"), every(1, Months);
    "service-y-rails", "Clean and lubricate the Y-axis rails", Some("Y-axis rails"), every(1, Months);
    "service-z-rail", "Clean and lubricate the Z-axis rail", Some("Z-axis rail"), every(1, Months);
    "lubricate-lead-screws", "Lubricate the Z-axis lead screw", Some("Z-axis lead screw"), every(3, Months);
    "lubricate-x-idler", "Oil the X-axis idler pulley", Some("X-axis idler pulley"), every(3, Months);
    "clean-part-cooling-fan", "Check and clean the part cooling fan", Some("Part cooling fan"), every(1, Weeks);
    "clean-hotend-cooling-fan", "Check and clean the hotend fan", Some("Hotend fan"), every(1, Weeks);
    "clean-hotend-heater", "Clean the hotend heater assembly", Some("Hotend heater"), every(1, Months);
);

// These are Bambu's baseline tables for 3D printing, not the adjusted
// cadences for laser work or regular use of high-temperature materials.
const H2_FILTER: Recommendation = Recommendation {
    url: "https://wiki.bambulab.com/en/h2/maintenance/replace-air-filter",
    ..CARBON_FILTER
};

const H2D: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/h2/maintenance/period-maintenance";
    "service-x-rail", "Clean and oil the X-axis rail", Some("X-axis rail"), every(1, Months);
    "service-y-rods", "Clean and oil the Y-axis rods", Some("Y-axis rods"), every(1, Months);
    "service-z-axis", "Clean and lubricate the Z-axis rods and screws", Some("Z-axis rods and lead screws"), every(1, Months);
    "service-nozzle-lift", "Clean and oil the left nozzle lift rail", Some("Left nozzle lift rail"), every(1, Months);
    "clean-exterior", "Wipe the printer exterior and screen", Some("Exterior and screen"), every(3, Months);
    "clean-heatbed", "Clean the heatbed", Some("Heatbed"), every(3, Months);
    "clean-toolhead", "Clean the toolhead", Some("Toolhead"), every(3, Months);
    "clean-camera-lenses", "Wipe the printer camera lenses", Some("Nozzle, toolhead, overhead and live cameras"), every(3, Months);
    "clean-flame-sensor", "Clean the flame sensor", Some("Flame sensor"), every(3, Months);
    "clean-enclosure", "Wipe the enclosure frame, panels and liners", Some("Enclosure"), every(3, Months);
    "clean-auxiliary-fan", "Clean the auxiliary cooling fan", Some("Auxiliary cooling fan"), every(3, Months);
    "clean-chamber-exhaust", "Clean the chamber exhaust and fan", Some("Chamber exhaust"), every(3, Months);
    "clean-filter-cover", "Clean the carbon filter cover", Some("Carbon filter cover"), every(3, Months);
    "inspect-extruder-gears", "Check and clean the extruder gears", Some("Extruder gears"), every(1, Weeks);
    @ H2_FILTER;
);

const H2S: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/h2s/maintenance/period-maintenance";
    "service-x-rail", "Clean and oil the X-axis rail", Some("X-axis rail"), every(1, Months);
    "service-y-rods", "Clean and oil the Y-axis rods", Some("Y-axis rods"), every(3, Months);
    "service-z-axis", "Clean and lubricate the Z-axis rods and screws", Some("Z-axis rods and lead screws"), every(3, Months);
    "clean-exterior", "Wipe the printer exterior and screen", Some("Exterior and screen"), every(3, Months);
    "clean-heatbed", "Clean the heatbed", Some("Heatbed"), every(3, Months);
    "clean-toolhead", "Clean the toolhead", Some("Toolhead"), every(3, Months);
    "clean-camera-lenses", "Wipe the printer camera lenses", Some("Toolhead, overhead and live cameras"), every(3, Months);
    "clean-flame-sensor", "Clean the flame sensor", Some("Flame sensor"), every(3, Months);
    "clean-enclosure", "Wipe the enclosure frame, panels and liners", Some("Enclosure"), every(3, Months);
    "clean-auxiliary-fan", "Clean the auxiliary cooling fan", Some("Auxiliary cooling fan"), every(3, Months);
    "clean-chamber-exhaust", "Clean the chamber exhaust and fan", Some("Chamber exhaust"), every(3, Months);
    "clean-filter-cover", "Clean the carbon filter cover", Some("Carbon filter cover"), every(3, Months);
    // The separate cleaning cadence in the table varies by use and material.
    "inspect-extruder-gears", "Check the extruder gears for debris", Some("Extruder gears"), every(1, Weeks);
    @ H2_FILTER;
);

const H2C: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/h2c/maintenance/period-maintenance";
    "service-x-rail", "Clean and oil the X-axis rail", Some("X-axis rail"), every(1, Months);
    "service-y-rods", "Clean and oil the Y-axis rods", Some("Y-axis rods"), every(3, Months);
    "service-z-axis", "Clean and lubricate the Z-axis rods and screws", Some("Z-axis rods and lead screws"), every(3, Months);
    "service-nozzle-lift", "Clean and oil the left nozzle lift rail", Some("Left nozzle lift rail"), every(1, Months);
    "service-hotend-rack", "Clean and lubricate the induction hotend rack", Some("Induction hotend rack"), every(1, Months);
    "clean-exterior", "Wipe the printer exterior and screen", Some("Exterior and screen"), every(3, Months);
    "clean-heatbed", "Clean the heatbed", Some("Heatbed"), every(3, Months);
    "service-toolhead", "Clean and lubricate the toolhead", Some("Toolhead"), every(3, Months);
    "clean-camera-lenses", "Wipe the printer camera lenses", Some("Nozzle, toolhead, overhead and live cameras"), every(3, Months);
    "clean-flame-sensor", "Clean the flame sensor", Some("Flame sensor"), every(3, Months);
    "clean-enclosure", "Wipe the enclosure cover, panels and liners", Some("Enclosure"), every(3, Months);
    "clean-auxiliary-fan", "Clean the auxiliary cooling fan", Some("Auxiliary cooling fan"), every(3, Months);
    "clean-chamber-exhaust", "Clean the chamber exhaust and fan", Some("Chamber exhaust"), every(3, Months);
    "clean-filter-cover", "Clean the carbon filter cover", Some("Carbon filter cover"), every(3, Months);
    "inspect-extruder-gears", "Check and clean the extruder gears", Some("Extruder gears"), every(1, Weeks);
    @ H2_FILTER;
);

const H3C: &[Recommendation] = schedule!(
    BAMBU, "https://wiki.bambulab.com/en/h3c/maintenance/periodic-maintenance";
    "replace-chamber-filter", "Replace the chamber air filter", Some("Chamber air filter"), every(1440, Hours);
);

#[cfg(test)]
#[path = "catalog_tests.rs"]
mod tests;
