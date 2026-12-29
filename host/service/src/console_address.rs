//! Display the operator-configured address without contacting the workshop or its TLS proxy.

use std::net::IpAddr;

use prism3d_identity::public_origin;
use qrcode::{QrCode, render::unicode::Dense1x2};

use crate::StartupError;

// Use dark modules on a light background on either terminal theme, and reset
// each line so color cannot spill onto the following shell prompt.
const QR_COLORS: &str = "\x1b[30;107m";
const RESET_COLORS: &str = "\x1b[0m";

/// Format the configured workshop origin and, for an address usable off-host,
/// its terminal QR. This reads no database or credentials and does not verify
/// that DNS or TLS is ready.
///
/// # Errors
/// Refuses a missing or invalid `PRISM3D_PUBLIC_URL`.
pub fn console_workshop_address() -> Result<String, StartupError> {
    address(std::env::var("PRISM3D_PUBLIC_URL").ok().as_deref())
}

fn address(value: Option<&str>) -> Result<String, StartupError> {
    let origin = value
        .and_then(public_origin)
        .ok_or(StartupError::PublicUrl)?;
    if on_host_only(&origin) {
        return Ok(format!(
            "{origin}\nUse this address only in a browser on this server."
        ));
    }
    let guidance = "Before entering a code, check that the browser shows this exact HTTPS origin without a certificate warning.";
    let mut output = format!("{origin}\n{guidance}");
    let Ok(code) = QrCode::new(origin.as_bytes()) else {
        output.push_str("\nThis address is too long for a QR code. Copy the address instead.");
        return Ok(output);
    };
    let qr = code.render::<Dense1x2>().module_dimensions(1, 1).build();
    for row in qr.lines() {
        output.push('\n');
        output.push_str(QR_COLORS);
        output.push_str(row);
        output.push_str(RESET_COLORS);
    }
    Ok(output)
}

pub(super) fn on_host_only(origin: &str) -> bool {
    reqwest::Url::parse(origin)
        .ok()
        .is_none_or(|url| url.host_str().is_none_or(on_host_name))
}

fn on_host_name(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    host == "localhost"
        || host.ends_with(".localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|address| {
                let address = address.to_canonical();
                address.is_loopback() || address.is_unspecified()
            })
}

#[cfg(test)]
mod tests;
