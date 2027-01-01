use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::ApiResult;

use super::super::input::{Compatibility, Price, invalid, revision, text};
use super::{PartId, PrinterId};

// Display names and workshop locations share the stock editor's text limit.
const LABEL_CHARS: usize = 160;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Nozzle,
    Plate,
    Hotend,
    Toolhead,
    Extruder,
    MaterialSystem,
    AddOn,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Details {
    kind: Kind,
    pub(super) name: String,
    catalog_entry: Option<String>,
    #[serde(default)]
    fit: Compatibility,
    code: Option<String>,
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
}

impl NewPart {
    pub(super) fn validate(mut self) -> ApiResult<Self> {
        self.details = self.details.validate()?;
        self.place = self.place.validate()?;
        if self.place == Place::Retired {
            return Err(invalid("A new part must have a place."));
        }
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
    fn validate(mut self) -> ApiResult<Self> {
        self.name = required(self.name, "Enter a part name.")?;
        self.catalog_entry = text(self.catalog_entry, LABEL_CHARS)?;
        self.code = text(self.code, LABEL_CHARS)?;
        self.fit.validate()?;
        if let Some(purchase) = &mut self.purchase {
            purchase.seller = text(purchase.seller.take(), LABEL_CHARS)?;
            purchase.order_number = text(purchase.order_number.take(), LABEL_CHARS)?;
            if let Some(price) = &mut purchase.price {
                price.validate()?;
            }
        }
        Ok(self)
    }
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
