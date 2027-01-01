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

/// What Prism3D knows of a model beyond the catalog: how it controls and draws it.
struct Known {
    id: &'static str,
    /// The catalog's id, where a saved printer's differs.
    catalog: Option<&'static str>,
    name: Option<&'static str>,
    drawing: Option<&'static str>,
    door_sensor: bool,
    chamber_limit: Option<u16>,
}

const fn known(id: &'static str) -> Known {
    Known {
        id,
        catalog: None,
        name: None,
        drawing: None,
        door_sensor: false,
        chamber_limit: None,
    }
}

const fn alias(id: &'static str, catalog: &'static str, name: &'static str) -> Known {
    Known {
        catalog: Some(catalog),
        name: Some(name),
        ..known(id)
    }
}

const fn drawn(id: &'static str, drawing: &'static str) -> Known {
    Known {
        drawing: Some(drawing),
        ..known(id)
    }
}

const fn door(id: &'static str, drawing: &'static str, chamber_limit: Option<u16>) -> Known {
    Known {
        door_sensor: true,
        chamber_limit,
        ..drawn(id, drawing)
    }
}

const KNOWN: &[Known] = &[
    alias(
        "prusa-core-one",
        "prusa-core-one-plus-gen2",
        "Prusa CORE One",
    ),
    alias(
        "prusa-core-one-l",
        "prusa-core-one-l-plus",
        "Prusa CORE One L",
    ),
    alias("prusa-xl", "prusa-xl-plus", "Prusa XL"),
    drawn("prusa-mk4", "open-frame"),
    drawn("prusa-mini-plus", "open-frame"),
    Known {
        catalog: Some("bambu-x1-carbon"),
        ..door("bambu-x1c", "enclosed", None)
    },
    door("bambu-x1", "enclosed", None),
    door("bambu-x1e", "enclosed", Some(60)),
    drawn("bambu-p1s", "enclosed"),
    drawn("bambu-p1p", "open-frame"),
    door("bambu-p2s", "enclosed", None),
    drawn("bambu-a1", "open-frame"),
    drawn("bambu-a1-mini", "open-frame"),
    door("bambu-h2d", "enclosed", Some(65)),
    door("bambu-h2d-pro", "enclosed", Some(65)),
    door("bambu-h2s", "enclosed", Some(65)),
    door("bambu-h2c", "toolchanger", Some(65)),
    door("bambu-h3c", "toolchanger", Some(65)),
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
    let known_as = KNOWN
        .iter()
        .find(|known| known.catalog.unwrap_or(known.id) == entry.id);
    Model {
        id: known_as.map_or_else(|| &*entry.id.clone().leak(), |known| known.id),
        name: known_as
            .and_then(|known| known.name)
            .unwrap_or_else(|| entry.full_name().leak()),
        title: entry.name.clone().leak(),
        brand: Some(entry.brand_name().to_owned().leak()),
        description: entry.description().leak(),
        protocol,
        drawing: known_as
            .and_then(|known| known.drawing)
            .unwrap_or_else(|| entry.drawing()),
        door_sensor: known_as.is_some_and(|known| known.door_sensor),
        chamber_limit: known_as.and_then(|known| known.chamber_limit),
    }
}

/// The catalog's printers that can be reached on the local network, by brand and then name,
/// and after them any other Moonraker printer.
pub static MODELS: LazyLock<Vec<Model>> = LazyLock::new(|| {
    let catalog: Catalog = serde_json::from_str(include_str!(
        "../../../../../shared/web/src/hardware-catalog/data.json"
    ))
    .expect("the bundled hardware catalog");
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
        for known in KNOWN {
            assert!(
                find(known.id).is_some(),
                "{} is not in the catalog",
                known.id
            );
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
