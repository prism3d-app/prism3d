use std::collections::BTreeSet;

use axum::extract::Multipart;
use axum::extract::multipart::{Field, MultipartError};
use axum::http::StatusCode;
use bytes::{Bytes, BytesMut};
use filament::invoice::MAX_FILE;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::{ApiError, ApiResult, internal};

use super::super::input::NewItem;
use super::review::{MAX_LINES, Purchase, ReviewLine};
use super::{FileDigest, OrderId};

// Allow 200 item names at the inventory field limit even in escaped Unicode JSON.
const SELECTION_LIMIT: usize = 512 * 1024;
const MULTIPART_FRAMING_LIMIT: usize = 16 * 1024;
pub(super) const BODY_LIMIT: usize = MAX_FILE + SELECTION_LIMIT + MULTIPART_FRAMING_LIMIT;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::printers::parts) struct Selection {
    pub(in crate::printers::parts) id: OrderId,
    pub(in crate::printers::parts) repeat: Option<OrderId>,
    lines: Vec<SelectionLine>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SelectionLine {
    index: i32,
    ordered: i32,
    arrived: i32,
    item: ItemChoice,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ItemChoice {
    Existing { id: Uuid },
    New { name: String },
}

pub(in crate::printers::parts) enum StockItem {
    Existing(Uuid),
    New(NewItem),
}

pub(in crate::printers::parts) struct SelectedLine<'a> {
    pub(in crate::printers::parts) index: i32,
    pub(in crate::printers::parts) ordered: i32,
    pub(in crate::printers::parts) arrived: i32,
    pub(in crate::printers::parts) evidence: &'a ReviewLine,
    pub(in crate::printers::parts) item: StockItem,
}

impl Selection {
    pub(super) fn fingerprint(&self, file: FileDigest) -> ApiResult<Vec<u8>> {
        let selection =
            serde_json::to_vec(self).map_err(internal("encode printer parts selection"))?;
        // Stable across equivalent JSON encodings, but bound to the exact PDF and choices.
        let mut digest = Sha256::new();
        digest.update(file);
        digest.update(selection);
        Ok(digest.finalize().to_vec())
    }

    pub(in crate::printers::parts) fn checked<'a>(
        &self,
        purchase: &'a Purchase,
    ) -> ApiResult<Vec<SelectedLine<'a>>> {
        check_indices(self.lines.iter().map(|line| line.index), BAD_SELECTION)?;
        self.lines
            .iter()
            .map(|line| line.checked(purchase))
            .collect()
    }
}

impl SelectionLine {
    fn checked<'a>(&self, purchase: &'a Purchase) -> ApiResult<SelectedLine<'a>> {
        let evidence = purchase.reviewable(self.index).ok_or(BAD_SELECTION)?;
        if self.ordered <= 0 || !(0..=self.ordered).contains(&self.arrived) {
            return Err(BAD_SELECTION);
        }
        let item = match &self.item {
            ItemChoice::Existing { id } => StockItem::Existing(*id),
            ItemChoice::New { name } => StockItem::New(NewItem::from_purchase(
                name.clone(),
                &purchase.seller,
                evidence.sku.as_deref(),
            )?),
        };
        Ok(SelectedLine {
            index: self.index,
            ordered: self.ordered,
            arrived: self.arrived,
            evidence,
            item,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::printers::parts) struct Receipt {
    pub(in crate::printers::parts) revision: i32,
    pub(in crate::printers::parts) lines: Vec<ReceiptLine>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::printers::parts) struct ReceiptLine {
    pub(in crate::printers::parts) index: i32,
    pub(in crate::printers::parts) quantity: i32,
}

impl Receipt {
    pub(super) fn checked(self) -> ApiResult<Self> {
        check_indices(self.lines.iter().map(|line| line.index), BAD_RECEIPT)?;
        if self.revision < 1 || self.lines.iter().any(|line| line.quantity <= 0) {
            return Err(BAD_RECEIPT);
        }
        Ok(self)
    }
}

fn check_indices(indices: impl Iterator<Item = i32>, error: ApiError) -> ApiResult<()> {
    let mut seen = BTreeSet::new();
    for index in indices {
        if usize::try_from(index).map_or(true, |index| index >= MAX_LINES) || !seen.insert(index) {
            return Err(error);
        }
    }
    if seen.is_empty() {
        return Err(error);
    }
    Ok(())
}

const BAD_SELECTION: ApiError = ApiError::CodedRefusal {
    code: "invoice_selection",
    reason: "Choose at least one eligible line with valid ordered and arrived counts.",
};

pub(in crate::printers::parts) const BAD_RECEIPT: ApiError = ApiError::CodedRefusal {
    code: "invoice_receipt",
    reason: "Choose at least one line with a quantity that is still outstanding.",
};

pub(super) async fn upload(mut form: Multipart) -> ApiResult<(Bytes, Selection)> {
    let mut file = None;
    let mut selection = None;
    while let Some(field) = form.next_field().await.map_err(upload_error)? {
        match field.name() {
            Some("file") if file.is_none() => file = Some(read_field(field, MAX_FILE).await?),
            Some("selection") if selection.is_none() && field.file_name().is_none() => {
                let bytes = read_field(field, SELECTION_LIMIT).await?;
                let Ok(parsed) = serde_json::from_slice(&bytes) else {
                    return Err(BAD_SELECTION);
                };
                selection = Some(parsed);
            }
            _ => return Err(BAD_SELECTION),
        }
    }
    file.zip(selection).ok_or(BAD_SELECTION)
}

async fn read_field(mut field: Field<'_>, limit: usize) -> ApiResult<Bytes> {
    let mut bytes = BytesMut::new();
    while let Some(chunk) = field.chunk().await.map_err(upload_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(ApiError::Status(StatusCode::PAYLOAD_TOO_LARGE));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes.freeze())
}

fn upload_error(error: MultipartError) -> ApiError {
    ApiError::Status(error.status())
}
