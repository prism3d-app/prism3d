use super::{QR_COLORS, RESET_COLORS, address};
use crate::StartupError;

fn qr_rows(output: &str) -> impl Iterator<Item = &str> {
    output.lines().filter_map(|line| {
        line.strip_prefix(QR_COLORS)
            .and_then(|row| row.strip_suffix(RESET_COLORS))
    })
}

fn scan_console(output: &str) -> String {
    let rows: Vec<Vec<char>> = qr_rows(output).map(|row| row.chars().collect()).collect();
    let width = rows[0].len();
    const PIXELS_PER_MODULE: usize = 4;
    let mut image = rqrr::PreparedImage::prepare_from_greyscale(
        width * PIXELS_PER_MODULE,
        rows.len() * 2 * PIXELS_PER_MODULE,
        |x, y| {
            let column = x / PIXELS_PER_MODULE;
            let module_row = y / PIXELS_PER_MODULE;
            let black = match rows[module_row / 2][column] {
                '█' => true,
                '▀' => module_row.is_multiple_of(2),
                '▄' => !module_row.is_multiple_of(2),
                ' ' => false,
                unknown => panic!("unexpected QR glyph {unknown}"),
            };
            if black { 0 } else { 255 }
        },
    );
    let grids = image.detect_grids();
    assert_eq!(grids.len(), 1);
    grids[0].decode().unwrap().1
}

#[test]
fn a_console_qr_scans_to_the_configured_https_origin_and_nothing_else() {
    let output = address(Some("https://workshop.example:2443/")).unwrap();
    assert_eq!(output.lines().next(), Some("https://workshop.example:2443"));
    assert_eq!(scan_console(&output), "https://workshop.example:2443");
}

#[test]
fn on_host_addresses_are_printed_without_a_qr() {
    for origin in [
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://[::1]:8080",
        "https://localhost.",
        "https://workshop.localhost",
        "https://[::ffff:127.0.0.1]",
        "https://0.0.0.0",
    ] {
        let output = address(Some(origin)).unwrap();
        assert_eq!(output.lines().next(), Some(origin));
        assert_eq!(qr_rows(&output).count(), 0);
    }
}

#[test]
fn missing_invalid_or_secret_bearing_addresses_produce_no_console_output() {
    for origin in [
        None,
        Some("http://192.168.1.50"),
        Some("https://workshop.example/login?code=fixture"),
        Some("https://user:fixture@workshop.example"),
    ] {
        assert!(matches!(address(origin), Err(StartupError::PublicUrl)));
    }
}

#[test]
fn an_address_too_long_to_scan_is_still_available_to_copy() {
    let origin = format!("https://{}example", "label.".repeat(750));
    let output = address(Some(&origin)).unwrap();
    assert_eq!(output.lines().next(), Some(origin.as_str()));
    assert_eq!(qr_rows(&output).count(), 0);
}
