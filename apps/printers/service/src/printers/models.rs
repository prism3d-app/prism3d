use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

use super::Protocol;

/// A printer model someone can pick when adding a printer, from the hardware catalog.
///
/// The model chooses the drawing and the description on the card. It does not
/// decide how many toolheads the card shows; those are read from the printer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Model {
    pub id: &'static str,
    /// The name on the card, with the brand.
    pub name: &'static str,
    /// The name in the model list, under its brand.
    pub title: &'static str,
    pub brand: Option<&'static str>,
    /// What the catalog states of its size and tools.
    pub description: &'static str,
    pub protocol: Protocol,
    /// Which drawing the card uses: `toolchanger`, `single`, `enclosed`, `open-frame`,
    /// or `open-toolchanger`.
    pub drawing: &'static str,
    /// Whether the printer has a door sensor, so the door it reports means something.
    #[serde(skip)]
    pub door_sensor: bool,
    /// The highest chamber temperature that can be set, for a printer that heats its chamber.
    #[serde(skip)]
    pub chamber_limit: Option<u16>,
}

impl Model {
    pub(super) fn is_snapmaker_u1(&self) -> bool {
        self.id == "snapmaker-u1"
    }

    pub(super) fn maker(&self) -> Option<prism3d_contracts::slicer_v2::Maker> {
        use prism3d_contracts::slicer_v2::Maker;
        self.brand.map(|brand| match brand {
            BAMBU_LAB => Maker::BambuLab,
            PRUSA => Maker::Prusa,
            _ => Maker::Other,
        })
    }
}

pub const OTHER: &str = "other-moonraker";

const PRUSA: &str = "Prusa";
const BAMBU_LAB: &str = "Bambu Lab";

// What Prism3D knows of a model beyond the catalog: how it controls and draws it.

/// A saved printer's model id and name, where they differ from the catalog's id.
const ALIASES: &[(&str, &str, &str)] = &[
    (
        "prusa-core-one",
        "prusa-core-one-plus-gen2",
        "Prusa CORE One",
    ),
    (
        "prusa-core-one-l",
        "prusa-core-one-l-plus",
        "Prusa CORE One L",
    ),
    ("prusa-xl", "prusa-xl-plus", "Prusa XL"),
    ("bambu-x1c", "bambu-x1-carbon", "Bambu Lab X1 Carbon"),
];

/// Drawings for models whose facts in the catalog do not settle one.
const DRAWINGS: &[(&str, &str)] = &[
    ("prusa-mk4", "open-frame"),
    ("prusa-mini-plus", "open-frame"),
    ("bambu-x1c", "enclosed"),
    ("bambu-x1", "enclosed"),
    ("bambu-x1e", "enclosed"),
    ("bambu-p1s", "enclosed"),
    ("bambu-p1p", "open-frame"),
    ("bambu-p2s", "enclosed"),
    ("bambu-a1", "open-frame"),
    ("bambu-a1-mini", "open-frame"),
    ("bambu-h2d", "enclosed"),
    ("bambu-h2d-pro", "enclosed"),
    ("bambu-h2s", "enclosed"),
    ("bambu-h2c", "toolchanger"),
    ("bambu-h3c", "toolchanger"),
];

/// The printers with a door sensor, and the chamber limit of each that heats its chamber.
const DOOR_SENSORS: &[(&str, Option<u16>)] = &[
    ("bambu-x1c", None),
    ("bambu-x1", None),
    ("bambu-x1e", Some(60)),
    ("bambu-p2s", None),
    ("bambu-h2d", Some(65)),
    ("bambu-h2d-pro", Some(65)),
    ("bambu-h2s", Some(65)),
    ("bambu-h2c", Some(65)),
    ("bambu-h3c", Some(65)),
];

#[derive(Deserialize)]
struct Catalog {
    models: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    name: String,
    brand: Brand,
    local_api: Vec<String>,
    enclosure: Option<String>,
    sizes: usize,
    volume: Option<Volume>,
    tool_positions: Option<u32>,
    tool_changer: Option<String>,
}

#[derive(Deserialize)]
struct Brand {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Volume {
    outline_mm: Vec<(f64, f64)>,
    height_mm: f64,
}

impl Entry {
    fn protocol(&self) -> Option<Protocol> {
        self.local_api.iter().find_map(|api| match api.as_str() {
            "moonraker" => Some(Protocol::Moonraker),
            "prusalink" => Some(Protocol::PrusaLink),
            "bambu-lan" => Some(Protocol::Bambu),
            _ => None,
        })
    }

    /// The name people know the brand by, where the catalog states its company's.
    fn brand_name(&self) -> &str {
        match self.brand.id.as_str() {
            "prusa" => PRUSA,
            "qidi" => "Qidi",
            "voron" => "Voron",
            _ => &self.brand.name,
        }
    }

    fn full_name(&self) -> String {
        let brand = self.brand_name();
        let name = self.name.strip_prefix("Original ").unwrap_or(&self.name);
        if name.starts_with(brand) {
            name.to_owned()
        } else {
            format!("{brand} {name}")
        }
    }

    fn description(&self) -> String {
        let size = match self.sizes {
            0 | 1 => self.volume.as_ref().map(Volume::dimensions),
            2 => Some("Two sizes".to_owned()),
            3 => Some("Three sizes".to_owned()),
            sizes => Some(format!("{sizes} sizes")),
        };
        let tools = self.tool_positions.filter(|count| *count > 1).map(|count| {
            let tool = match self.tool_changer.as_deref() {
                Some("toolhead") => "toolheads",
                _ => "nozzles",
            };
            format!("{count} {tool}")
        });
        [size, tools]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · ")
    }

    fn drawing(&self) -> &'static str {
        let enclosure = self.enclosure.as_deref();
        match (self.tool_changer.as_deref(), enclosure) {
            (Some("toolhead"), Some("stock")) => "toolchanger",
            (Some("toolhead"), _) => "open-toolchanger",
            (_, Some("stock")) => "enclosed",
            (_, Some("optional" | "none")) => "open-frame",
            _ => "single",
        }
    }
}

impl Volume {
    fn dimensions(&self) -> String {
        let span = |axis: fn(&(f64, f64)) -> f64| {
            let values = self.outline_mm.iter().map(axis);
            values.clone().fold(f64::MIN, f64::max) - values.fold(f64::MAX, f64::min)
        };
        format!(
            "{} × {} × {} mm",
            span(|point| point.0),
            span(|point| point.1),
            self.height_mm
        )
    }
}

fn model(entry: &Entry, protocol: Protocol) -> Model {
    let alias = ALIASES.iter().find(|(_, catalog, _)| *catalog == entry.id);
    let id: &'static str = match alias {
        Some((id, ..)) => id,
        None => entry.id.clone().leak(),
    };
    let door = DOOR_SENSORS.iter().find(|(known, _)| *known == id);
    Model {
        id,
        name: match alias {
            Some((.., name)) => name,
            None => entry.full_name().leak(),
        },
        title: entry.name.clone().leak(),
        brand: Some(entry.brand_name().to_owned().leak()),
        description: entry.description().leak(),
        protocol,
        drawing: DRAWINGS
            .iter()
            .find(|(known, _)| *known == id)
            .map_or_else(|| entry.drawing(), |(_, drawing)| drawing),
        door_sensor: door.is_some(),
        chamber_limit: door.and_then(|(_, limit)| *limit),
    }
}

pub(super) const HARDWARE_CATALOG: &str =
    include_str!("../../../../../shared/web/src/hardware-catalog/data.json");

/// The catalog's printers that can be reached on the local network, by brand and then name,
/// and after them any other Moonraker printer.
pub static MODELS: LazyLock<Vec<Model>> = LazyLock::new(|| {
    let catalog: Catalog =
        serde_json::from_str(HARDWARE_CATALOG).expect("the bundled hardware catalog");
    let mut models: Vec<Model> = catalog
        .models
        .iter()
        .filter_map(|entry| Some(model(entry, entry.protocol()?)))
        .collect();
    models.sort_by_key(|model| (model.brand, model.title));
    models.push(Model {
        id: OTHER,
        name: "Other Moonraker printer",
        title: "Other Moonraker printer",
        brand: None,
        description: "Any other Klipper printer",
        protocol: Protocol::Moonraker,
        drawing: "single",
        door_sensor: false,
        chamber_limit: None,
    });
    models
});

pub fn find(id: &str) -> Option<&'static Model> {
    MODELS.iter().find(|model| model.id == id)
}

/// A stored id that is missing or no longer in the list is shown as the generic model.
pub fn resolve(id: Option<&str>) -> &'static Model {
    id.and_then(find)
        .unwrap_or_else(|| find(OTHER).expect("generic model"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_or_missing_model_is_the_generic_one() {
        assert_eq!(resolve(Some("snapmaker-u1")).drawing, "open-toolchanger");
        assert_eq!(resolve(Some("retired-model")).id, OTHER);
        assert_eq!(resolve(None).id, OTHER);
        assert!(find("retired-model").is_none());
        assert_eq!(
            find("prusa-core-one").map(|model| model.protocol),
            Some(Protocol::PrusaLink)
        );
    }

    #[test]
    fn a_saved_id_keeps_its_name_where_the_catalogs_differs() {
        let saved = find("prusa-core-one").expect("saved id");
        assert_eq!(saved.name, "Prusa CORE One");
        assert_eq!(saved.title, "CORE One+ (Gen 2)");
        assert!(find("prusa-core-one-plus-gen2").is_none());
        assert_eq!(
            find("bambu-x1c").expect("saved id").name,
            "Bambu Lab X1 Carbon"
        );
        let aliased = ALIASES.iter().map(|(id, ..)| id);
        let drawn = DRAWINGS.iter().map(|(id, _)| id);
        let doors = DOOR_SENSORS.iter().map(|(id, _)| id);
        for id in aliased.chain(drawn).chain(doors) {
            assert!(find(id).is_some(), "{id} is not in the catalog");
        }
    }

    #[test]
    fn a_description_states_only_what_the_catalog_does() {
        let description = |id| find(id).expect("model").description;
        assert_eq!(
            description("snapmaker-u1"),
            "270 × 270 × 270 mm · 4 toolheads"
        );
        assert_eq!(description("voron-2"), "Three sizes");
        assert_eq!(description("sovol-sv08-max"), "");
        assert_eq!(description("bambu-h2d"), "350 × 320 × 325 mm · 2 nozzles");
    }

    #[test]
    fn a_new_model_is_drawn_from_what_is_known_of_it() {
        let drawing = |id| find(id).expect("model").drawing;
        assert_eq!(drawing("voron-0"), "enclosed");
        assert_eq!(drawing("voron-legacy"), "open-frame");
        assert_eq!(drawing("qidi-q1-pro"), "single");
        assert_eq!(drawing("prusa-core-one-plus-gen2-indx"), "toolchanger");
        assert_eq!(drawing("prusa-mk4s"), "open-frame");
        assert_eq!(drawing("prusa-xl"), "open-toolchanger");
        assert_eq!(MODELS.last().map(|model| model.id), Some(OTHER));
    }
}
