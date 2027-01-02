//! Turn exact, unconditional catalog factory fittings into opening inventory records.

use std::sync::LazyLock;

use chrono::Utc;
use serde::Deserialize;
use uuid::Uuid;

use crate::database::Transaction;
use crate::error::ApiResult;
use crate::printers::models::HARDWARE_CATALOG;

use super::PrinterId;
use super::input::{Kind, NewPart};
use super::store::{self, Actor};

static CATALOG: LazyLock<Catalog> =
    LazyLock::new(|| serde_json::from_str(HARDWARE_CATALOG).expect("the bundled factory catalog"));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    version: String,
    factory_parts: Vec<Setup>,
    parts: Vec<Part>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    printer_id: String,
    variant: Option<String>,
    fittings: Vec<Fitting>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fitting {
    part_id: String,
    position: String,
    condition: Option<String>,
    nozzle_diameter_mm: Option<f64>,
}

#[derive(Deserialize)]
struct Part {
    id: String,
    name: String,
    kind: String,
}

impl Setup {
    fn paired(&self, fitting: &Fitting, from: &str, to: &str) -> Option<&Fitting> {
        let other = format!("{}{to}", fitting.position.strip_suffix(from)?);
        self.fittings.iter().find(|candidate| {
            candidate.condition.is_none()
                && candidate.position == other
                && candidate.part_id == fitting.part_id
        })
    }
}

impl Catalog {
    fn drafts(&self, printer: PrinterId, model: &str) -> Vec<NewPart> {
        let Some(setup) = self
            .factory_parts
            .iter()
            .find(|setup| setup.printer_id == model && setup.variant.is_none())
        else {
            return Vec::new();
        };
        setup
            .fittings
            .iter()
            .filter(|fitting| fitting.condition.is_none())
            .filter_map(|fitting| self.draft(setup, fitting, printer, model))
            .collect()
    }

    fn draft(
        &self,
        setup: &Setup,
        fitting: &Fitting,
        printer: PrinterId,
        model: &str,
    ) -> Option<NewPart> {
        let part = self.parts.iter().find(|part| part.id == fitting.part_id)?;
        let kind: Kind =
            serde_json::from_value(serde_json::Value::String(part.kind.replace('-', "_"))).ok()?;
        // The catalog can describe a nozzle built into a hotend at both positions.
        // One physical assembly has one record, even when its nozzle spec is also published.
        if matches!(kind, Kind::Hotend) && setup.paired(fitting, ".nozzle", ".hotend").is_some() {
            return None;
        }
        let diameter = fitting.nozzle_diameter_mm.or_else(|| {
            setup
                .paired(fitting, ".hotend", ".nozzle")?
                .nozzle_diameter_mm
        });
        let name = diameter.map_or_else(
            || part.name.clone(),
            |mm| format!("{} · {mm} mm", part.name),
        );
        let position = match fitting.position.as_str() {
            "bed" => "Bed".into(),
            position => position.into(),
        };
        Some(NewPart::factory(
            printer,
            model,
            position,
            kind,
            name,
            part.id.clone(),
        ))
    }
}

pub(in crate::printers) async fn seed_factory(
    tx: &mut Transaction<'_>,
    printer_id: Uuid,
    model: &str,
) -> ApiResult<bool> {
    let printer_id = PrinterId(printer_id);
    let drafts = CATALOG.drafts(printer_id, model);
    if drafts.is_empty() {
        return Ok(false);
    }
    let actor = Actor::Factory {
        printer_id,
        catalog_version: CATALOG.version.clone(),
    };
    let today = Utc::now().date_naive();
    for draft in drafts {
        store::add(tx, draft.validate(today)?, &actor).await?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn factory_defaults_require_an_exact_model_and_an_unconditional_default_fitting() {
        let catalog: Catalog = serde_json::from_value(json!({
            "version":"fixture",
            "parts":[{"id":"sheet","kind":"plate","name":"Print sheet"}],
            "factoryParts":[
                {"printerId":"known","variant":"alternative","fittings":[
                    {"partId":"sheet","position":"alternate"}
                ]},
                {"printerId":"known","variant":null,"fittings":[
                    {"partId":"sheet","position":"bed"},
                    {"partId":"sheet","position":"second-bed","condition":"with an accessory"},
                    {"partId":"unpublished","position":"third-bed"}
                ]}
            ]
        }))
        .unwrap();
        let printer = PrinterId(Uuid::nil());
        assert!(catalog.drafts(printer, "unknown").is_empty());
        let drafts = catalog.drafts(printer, "known");
        let [draft] = drafts.as_slice() else {
            panic!("expected one proven default")
        };
        assert_eq!(draft.details.name, "Print sheet");
        assert!(matches!(draft.details.kind, Kind::Plate));
        assert!(
            matches!(&draft.place, super::super::input::Place::Printer { position, .. } if position == "Bed")
        );
    }

    #[test]
    fn the_bundled_u1_setup_records_the_hotend_and_its_built_in_nozzle_as_one_part() {
        let drafts = CATALOG.drafts(PrinterId(Uuid::nil()), "snapmaker-u1");
        assert_eq!(drafts.len(), 9);
        let hotends: Vec<_> = drafts
            .iter()
            .filter(|part| matches!(part.details.kind, Kind::Hotend))
            .collect();
        assert_eq!(hotends.len(), 4);
        assert!(
            hotends
                .iter()
                .all(|part| part.details.name
                    == "Hot End for Snapmaker U1 (Stainless Steel) · 0.4 mm")
        );
    }
}
