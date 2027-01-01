use std::str::FromStr;

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};

const PART_NUMBER_CHARS: usize = 120;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Category {
    Cleaning,
    Lubricants,
    Filters,
    CablesAndFasteners,
    Other,
}

impl Category {
    pub(super) const CHOICES: [(Self, &'static str); 5] = [
        (Self::Cleaning, "Cleaning"),
        (Self::Lubricants, "Lubricants"),
        (Self::Filters, "Filters"),
        (Self::CablesAndFasteners, "Cables and fasteners"),
        (Self::Other, "Other"),
    ];
}

#[derive(Serialize, Deserialize)]
pub(super) struct Details {
    pub(super) name: String,
    category: Option<Category>,
    pub(super) unit: Option<String>,
    pub(super) part_number: Option<String>,
    location: Option<String>,
    pub(super) seller: Option<String>,
    reorder_level: Option<i32>,
    #[serde(default)]
    compatibility: Compatibility,
    last_paid: Option<Price>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Compatibility {
    #[default]
    Unknown,
    Universal,
    Models {
        models: Vec<String>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Price {
    amount: String,
    currency: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NewItem {
    pub(super) on_hand: i32,
    #[serde(flatten)]
    pub(super) details: Details,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Revision {
    pub(super) revision: i32,
    #[serde(flatten)]
    pub(super) details: Details,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Change {
    Receipt,
    Use,
    Return,
    Correction,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Adjustment {
    pub(super) revision: i32,
    pub(super) kind: Change,
    quantity: i32,
    pub(super) note: Option<String>,
}

pub(super) fn exact_model(id: &str) -> bool {
    use super::super::models;
    id != models::OTHER && models::find(id).is_some()
}

impl Details {
    fn validate(mut self) -> ApiResult<Self> {
        self.name = text(Some(self.name), 160)?.ok_or_else(|| invalid("Enter an item name."))?;
        self.unit = text(self.unit, 40)?;
        self.part_number = text(self.part_number, PART_NUMBER_CHARS)?;
        self.location = text(self.location, 160)?;
        self.seller = text(self.seller, 160)?;
        if let Some(level) = self.reorder_level {
            count(level)?;
        }
        self.compatibility.validate()?;
        if let Some(price) = &mut self.last_paid {
            price.validate()?;
        }
        Ok(self)
    }
}

impl Compatibility {
    pub(super) fn validate(&mut self) -> ApiResult<()> {
        if let Self::Models { models } = self {
            if models.is_empty() || models.iter().any(|id| !exact_model(id)) {
                return Err(invalid("Choose at least one exact printer model."));
            }
            models.sort_unstable();
            models.dedup();
        }
        Ok(())
    }
}

impl Price {
    pub(super) fn validate(&mut self) -> ApiResult<()> {
        self.currency = self.currency.trim().to_ascii_uppercase();
        if self.currency.len() != 3 || !self.currency.bytes().all(|c| c.is_ascii_uppercase()) {
            return Err(invalid("Enter a three-letter currency code."));
        }
        let amount = self.amount.trim();
        // Store an exact decimal, not a browser float or a rounded minor-unit value.
        let value = Decimal::from_str(amount)
            .ok()
            .filter(|value| !value.is_sign_negative() && value.scale() <= 6)
            .filter(|_| {
                amount.len() <= 20 && amount.bytes().all(|c| c.is_ascii_digit() || c == b'.')
            })
            .ok_or_else(|| invalid("Enter a nonnegative price with up to six decimal places."))?;
        self.amount = value.normalize().to_string();
        Ok(())
    }
}

impl NewItem {
    pub(super) fn from_purchase(name: String, seller: &str, sku: Option<&str>) -> ApiResult<Self> {
        Self {
            on_hand: 0,
            details: Details {
                name,
                category: None,
                unit: None,
                // A longer vendor label still belongs to the purchase evidence.
                part_number: sku
                    .filter(|sku| sku.chars().count() <= PART_NUMBER_CHARS)
                    .map(str::to_owned),
                location: None,
                seller: Some(seller.to_owned()),
                reorder_level: None,
                compatibility: Compatibility::Unknown,
                last_paid: None,
            },
        }
        .validate()
    }

    pub(super) fn validate(mut self) -> ApiResult<Self> {
        count(self.on_hand)?;
        self.details = self.details.validate()?;
        Ok(self)
    }
}

impl Revision {
    pub(super) fn validate(mut self) -> ApiResult<Self> {
        revision(self.revision)?;
        self.details = self.details.validate()?;
        Ok(self)
    }
}

impl Adjustment {
    pub(super) fn receipt(revision: i32, quantity: i32) -> ApiResult<Self> {
        Self {
            revision,
            kind: Change::Receipt,
            quantity,
            note: None,
        }
        .validate()
    }

    pub(super) fn maintenance(revision: i32, kind: Change, note: &str) -> ApiResult<Self> {
        Self {
            revision,
            kind,
            quantity: 1,
            note: Some(note.to_owned()),
        }
        .validate()
    }

    pub(super) fn validate(mut self) -> ApiResult<Self> {
        revision(self.revision)?;
        count(self.quantity)?;
        if self.quantity == 0 && !matches!(self.kind, Change::Correction) {
            return Err(invalid("Enter at least one unit."));
        }
        self.note = text(self.note, 500)?;
        Ok(self)
    }

    pub(super) fn next_count(&self, on_hand: i32) -> ApiResult<i32> {
        let next = match self.kind {
            Change::Receipt | Change::Return => on_hand.checked_add(self.quantity),
            Change::Use => on_hand.checked_sub(self.quantity),
            Change::Correction => Some(self.quantity),
        };
        next.filter(|&value| value >= 0)
            .ok_or_else(|| invalid("This change would put stock outside the allowed count."))
    }
}

impl Change {
    pub(super) fn stored(self) -> &'static str {
        match self {
            Self::Receipt => "receipt",
            Self::Use => "use",
            Self::Return => "return",
            Self::Correction => "correction",
        }
    }
}

pub(super) fn text(value: Option<String>, limit: usize) -> ApiResult<Option<String>> {
    let Some(value) = value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    if value.chars().count() > limit || value.contains('\0') {
        return Err(invalid("Enter text within the field limit."));
    }
    Ok(Some(value.to_owned()))
}

fn count(value: i32) -> ApiResult<()> {
    if value < 0 {
        return Err(invalid("Enter a nonnegative whole count."));
    }
    Ok(())
}

pub(super) fn revision(value: i32) -> ApiResult<()> {
    if value < 1 || value == i32::MAX {
        return Err(invalid("Reload the item before making changes."));
    }
    Ok(())
}

pub(super) fn invalid(reason: &'static str) -> ApiError {
    ApiError::CodedRefusal {
        code: "part_input",
        reason,
    }
}
