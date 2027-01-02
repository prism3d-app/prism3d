use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};

use crate::error::ApiResult;

use super::super::input::{Compatibility, Price, invalid, revision, text};
use super::{PartId, PrinterId};

// Display names and workshop locations share the stock editor's text limit.
const LABEL_CHARS: usize = 160;
const SIZE_KEY_CHARS: usize = 256;
// Bound how many individual records and opening history entries one request writes.
const MAX_QUANTITY: i32 = 50;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Nozzle,
    Plate,
    Hotend,
    Toolhead,
    Extruder,
    MaterialSystem,
    AddOn,
    Other,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Details {
    pub(super) kind: Kind,
    pub(super) name: String,
    catalog_entry: Option<String>,
    catalog_size: Option<String>,
    #[serde(default)]
    fit: Compatibility,
    pub(super) code: Option<String>,
    added_on: Option<NaiveDate>,
    purchase: Option<Purchase>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Purchase {
    seller: Option<String>,
    bought_on: Option<NaiveDate>,
    order_number: Option<String>,
    price: Option<Price>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Place {
    Holding,
    Shelf {
        name: String,
    },
    Printer {
        printer_id: PrinterId,
        position: String,
    },
    Retired,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NewPart {
    pub(super) details: Details,
    pub(super) place: Place,
    #[serde(default = "one_part")]
    pub(super) quantity: i32,
}

fn one_part() -> i32 {
    1
}

impl NewPart {
    pub(super) fn factory(
        printer_id: PrinterId,
        model: &str,
        position: String,
        kind: Kind,
        name: String,
        catalog_entry: String,
    ) -> Self {
        Self {
            details: Details {
                kind,
                name,
                catalog_entry: Some(catalog_entry),
                catalog_size: None,
                fit: Compatibility::Models {
                    models: vec![model.to_owned()],
                },
                code: None,
                added_on: None,
                purchase: None,
            },
            place: Place::Printer {
                printer_id,
                position,
            },
            quantity: 1,
        }
    }

    pub(super) fn validate(mut self, today: NaiveDate) -> ApiResult<Self> {
        self.details = self.details.validate(today)?;
        self.place = self.place.validate()?;
        if self.place == Place::Retired {
            return Err(invalid("A new part must have a place."));
        }
        if !(1..=MAX_QUANTITY).contains(&self.quantity) {
            return Err(invalid("Add between 1 and 50 parts at a time."));
        }
        if self.quantity > 1 && (self.place.printer().is_some() || self.details.code.is_some()) {
            return Err(invalid(
                "Add one part at a time to a printer position or with a specific code.",
            ));
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CatalogUpdate {
    pub(super) revision: i32,
    // Both keys must be present, even when explicitly clearing the association.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    catalog_entry: Option<String>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    catalog_size: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum CatalogChange {
    Linked {
        catalog_entry: String,
        catalog_size: Option<String>,
    },
    Unlinked,
}

impl CatalogUpdate {
    pub(super) fn validate(mut self) -> ApiResult<Self> {
        revision(self.revision)?;
        validate_catalog(&mut self.catalog_entry, self.catalog_size.as_deref())?;
        Ok(self)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Movement {
    pub(super) revision: i32,
    pub(super) destination: Place,
    pub(super) replacement: Option<Replacement>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Replacement {
    pub(super) id: PartId,
    pub(super) revision: i32,
}

impl Movement {
    pub(super) fn validate(mut self) -> ApiResult<Self> {
        revision(self.revision)?;
        if let Some(replacement) = &self.replacement {
            revision(replacement.revision)?;
        }
        self.destination = self.destination.validate()?;
        Ok(self)
    }
}

impl Details {
    fn validate(mut self, today: NaiveDate) -> ApiResult<Self> {
        self.name = required(self.name, "Enter a part name.")?;
        validate_catalog(&mut self.catalog_entry, self.catalog_size.as_deref())?;
        self.code = text(self.code, LABEL_CHARS)?;
        self.fit.validate()?;
        if self
            .added_on
            .is_some_and(|date| date.year() < 1 || date > today)
        {
            return Err(invalid("Enter an added-on date on or before today."));
        }
        if let Some(purchase) = &mut self.purchase {
            purchase.seller = text(purchase.seller.take(), LABEL_CHARS)?;
            purchase.order_number = text(purchase.order_number.take(), LABEL_CHARS)?;
            if let Some(price) = &mut purchase.price {
                price.validate()?;
            }
        }
        Ok(self)
    }

    pub(super) fn change_catalog(&mut self, update: CatalogUpdate) -> Option<CatalogChange> {
        let CatalogUpdate {
            catalog_entry,
            catalog_size,
            ..
        } = update;
        if self.catalog_entry == catalog_entry && self.catalog_size == catalog_size {
            return None;
        }
        self.catalog_entry = catalog_entry.clone();
        self.catalog_size = catalog_size.clone();
        Some(match catalog_entry {
            Some(catalog_entry) => CatalogChange::Linked {
                catalog_entry,
                catalog_size,
            },
            None => CatalogChange::Unlinked,
        })
    }
}

fn validate_catalog(entry: &mut Option<String>, size: Option<&str>) -> ApiResult<()> {
    if let Some(value) = entry.take() {
        *entry = Some(required(value, "Enter a catalog entry or use null.")?);
    }
    if let Some(size) = size {
        if entry.is_none() {
            return Err(invalid("Choose a catalog entry before choosing its size."));
        }
        // A size key identifies a variant; it is not a label to trim or normalize.
        if size.trim().is_empty() || size.chars().count() > SIZE_KEY_CHARS || size.contains('\0') {
            return Err(invalid("Enter a catalog size key within the field limit."));
        }
    }
    Ok(())
}

impl Place {
    pub(super) fn printer(&self) -> Option<PrinterId> {
        match self {
            Self::Printer { printer_id, .. } => Some(*printer_id),
            Self::Holding | Self::Shelf { .. } | Self::Retired => None,
        }
    }

    fn validate(self) -> ApiResult<Self> {
        Ok(match self {
            Self::Holding | Self::Retired => self,
            Self::Shelf { name } => Self::Shelf {
                name: required(name, "Enter a shelf or bin name.")?,
            },
            Self::Printer {
                printer_id,
                position,
            } => Self::Printer {
                printer_id,
                position: required(position, "Enter the printer position.")?,
            },
        })
    }
}

fn required(value: String, reason: &'static str) -> ApiResult<String> {
    text(Some(value), LABEL_CHARS)?.ok_or_else(|| invalid(reason))
}
