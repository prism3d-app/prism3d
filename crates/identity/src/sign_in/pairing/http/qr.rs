use qrcode::{Color, QrCode};
use serde::Serialize;
use std::fmt::Write;

const QUIET_ZONE: usize = 4;
const APPROVAL_PAGE: &str = "/settings?view=approve-browser#pairing=";

#[derive(Serialize)]
pub(super) struct ReviewCode {
    url: String,
    size: usize,
    path: String,
}

/// Encode only a local review link and its selector. Nothing in the QR can
/// prove browser ownership or complete a request.
pub(super) fn review_code(origin: &str, selector: &str) -> Option<ReviewCode> {
    let url = format!("{origin}{APPROVAL_PAGE}{selector}");
    let code = QrCode::new(url.as_bytes()).ok()?;
    let width = code.width();
    let mut path = String::new();
    for (row, modules) in code.to_colors().chunks_exact(width).enumerate() {
        for (column, module) in modules.iter().enumerate() {
            if *module == Color::Dark {
                let x = column + QUIET_ZONE;
                let y = row + QUIET_ZONE;
                let _ = write!(path, "M{x} {y}h1v1h-1z");
            }
        }
    }
    Some(ReviewCode {
        url,
        size: width + 2 * QUIET_ZONE,
        path,
    })
}
