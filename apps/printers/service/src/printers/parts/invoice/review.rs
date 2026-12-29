use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::NaiveDate;
use filament::invoice::{Invoice, Line, Vendor};
use serde::Serialize;
use uuid::Uuid;

use crate::error::{ApiError, ApiResult};

use super::super::store::Item;
use super::{FileDigest, OrderIdentity, Repeat};

pub(in crate::printers::parts) const MAX_LINES: usize = 200;
const MAX_LABEL_CHARS: usize = 300;

#[derive(Serialize)]
pub(in crate::printers::parts) struct Purchase {
    vendor: Vendor,
    pub(in crate::printers::parts) seller: String,
    pub(in crate::printers::parts) order_number: Option<String>,
    pub(in crate::printers::parts) bought_on: Option<NaiveDate>,
    pub(in crate::printers::parts) currency: Option<String>,
    lines: Vec<ReviewLine>,
    pub(super) repeat: Option<Repeat>,
}

#[derive(Serialize)]
pub(in crate::printers::parts) struct ReviewLine {
    index: usize,
    pub(in crate::printers::parts) name: String,
    pub(in crate::printers::parts) variant: Option<String>,
    pub(in crate::printers::parts) sku: Option<String>,
    pub(in crate::printers::parts) quantity: u32,
    pub(in crate::printers::parts) net_total: String,
    #[serde(flatten)]
    decision: Decision,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Decision {
    Excluded {
        reason: Excluded,
    },
    Review {
        suggested_item: Option<Uuid>,
        check_pack_count: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Excluded {
    Filament,
    Fee,
    Equipment,
}

impl Purchase {
    pub(super) fn new(invoice: Invoice, items: &[Item]) -> ApiResult<Self> {
        let vendor = invoice.vendor.ok_or(BAD_INVOICE)?;
        if invoice.lines.is_empty() || invoice.lines.len() > MAX_LINES {
            return Err(BAD_INVOICE);
        }
        let seller = vendor.name();
        let lines = invoice
            .lines
            .into_iter()
            .enumerate()
            .map(|(index, line)| ReviewLine::new(index, line, seller, items))
            .collect::<ApiResult<_>>()?;
        Ok(Self {
            vendor,
            seller: seller.to_owned(),
            order_number: optional_label(invoice.order_number)?,
            bought_on: invoice.order_date.or(invoice.invoice_date),
            currency: invoice.currency,
            lines,
            repeat: None,
        })
    }

    pub(super) fn identity(&self, digest: FileDigest) -> OrderIdentity {
        OrderIdentity(match &self.order_number {
            Some(number) => format!("order:{}:{}", self.seller, number.to_ascii_uppercase()),
            None => format!("file:{}", URL_SAFE_NO_PAD.encode(digest)),
        })
    }

    pub(in crate::printers::parts) fn reviewable(&self, index: i32) -> Option<&ReviewLine> {
        self.lines
            .get(usize::try_from(index).ok()?)
            .filter(|line| matches!(line.decision, Decision::Review { .. }))
    }
}

impl ReviewLine {
    fn new(index: usize, line: Line, seller: &str, items: &[Item]) -> ApiResult<Self> {
        let decision = excluded(&line).map_or_else(
            || Decision::Review {
                suggested_item: exact_match(&line, seller, items),
                check_pack_count: mentions_pack(&line),
            },
            |reason| Decision::Excluded { reason },
        );
        Ok(Self {
            index,
            name: label(line.name)?,
            variant: optional_label(line.detail)?,
            sku: optional_label(line.sku)?,
            quantity: line.quantity,
            net_total: line.total.normalize().to_string(),
            decision,
        })
    }
}

const BAD_INVOICE: ApiError = ApiError::CodedRefusal {
    code: "invalid_invoice",
    reason: "This invoice has no reviewable purchase lines, too many lines, or an invalid label.",
};

fn label(value: String) -> ApiResult<String> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > MAX_LABEL_CHARS || value.contains('\0') {
        return Err(BAD_INVOICE);
    }
    Ok(value.to_owned())
}

fn optional_label(value: Option<String>) -> ApiResult<Option<String>> {
    value
        .filter(|value| !value.trim().is_empty())
        .map(label)
        .transpose()
}

fn exact_match(line: &Line, seller: &str, items: &[Item]) -> Option<Uuid> {
    let sku = line.sku.as_deref()?.trim();
    // A matching base number cannot hide an explicitly different variant. Until there
    // is confirmed purchase evidence, require the existing item's label to agree too.
    let name = match line
        .detail
        .as_deref()
        .map(str::trim)
        .filter(|detail| !detail.is_empty())
    {
        Some(variant) => format!("{} {variant}", line.name.trim()),
        None => line.name.trim().to_owned(),
    };
    let name = normalized(&name);
    let mut matching = items.iter().filter(|item| {
        matches_text(item.details.seller.as_deref(), seller)
            && matches_text(item.details.part_number.as_deref(), sku)
            && normalized(&item.details.name) == name
    });
    let first = matching.next()?;
    matching.next().is_none().then_some(first.id)
}

fn matches_text(value: Option<&str>, expected: &str) -> bool {
    !expected.is_empty() && value.is_some_and(|value| value.trim().eq_ignore_ascii_case(expected))
}

fn normalized(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn excluded(line: &Line) -> Option<Excluded> {
    if line.filament.is_some() {
        return Some(Excluded::Filament);
    }
    let title = normalized(&line.name);
    if title == "filament" {
        return Some(Excluded::Filament);
    }
    if has_heading(
        &title,
        &[
            "shipping",
            "delivery fee",
            "sales tax",
            "duties",
            "vat",
            "warranty",
            "extended warranty",
            "handling fee",
        ],
    ) {
        return Some(Excluded::Fee);
    }
    is_complete_printer(&title).then_some(Excluded::Equipment)
}

fn has_heading(title: &str, labels: &[&str]) -> bool {
    labels.iter().any(|label| {
        title.strip_prefix(label).is_some_and(|suffix| {
            suffix.is_empty() || suffix.starts_with([' ', ':', '(', '–', '-'])
        })
    })
}

fn is_complete_printer(title: &str) -> bool {
    // Exact model names are sold as equipment; do not exclude spares merely
    // because their titles include the compatible printer's name.
    matches!(title, "3d printer" | "original prusa 3d printer")
        || super::super::super::models::MODELS
            .iter()
            .filter(|model| super::super::input::exact_model(model.id))
            .any(|model| {
                let name = normalized(model.name);
                equipment_label(title, &name)
                    || name
                        .strip_prefix("bambu lab ")
                        .is_some_and(|alias| equipment_label(title, alias))
                    || (name.starts_with("prusa ")
                        && title
                            .strip_prefix("original ")
                            .is_some_and(|alias| equipment_label(alias, &name)))
            })
}

fn equipment_label(title: &str, model: &str) -> bool {
    title.strip_prefix(model).is_some_and(|suffix| {
        matches!(
            suffix,
            "" | " combo" | " kit" | " 3d printer" | " 3d printer combo" | " 3d printer kit"
        )
    })
}

fn mentions_pack(line: &Line) -> bool {
    [&line.name[..], line.detail.as_deref().unwrap_or("")]
        .into_iter()
        .flat_map(|text| text.split(|character: char| !character.is_alphanumeric()))
        .any(|word| {
            ["pack", "packs", "set", "sets", "pcs", "pieces"]
                .iter()
                .any(|marker| word.eq_ignore_ascii_case(marker))
        })
}
