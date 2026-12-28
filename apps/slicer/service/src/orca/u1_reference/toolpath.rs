//! Check the stock single-tool output without executing any printer command.

use std::collections::BTreeMap;

use test_support::slicer::Toolpath;

pub(super) fn check(gcode: &str) {
    let path = Toolpath(gcode);
    assert_eq!(path.orca_version(), Some("2.5.5"));
    assert_eq!(
        path.setting("printer_settings_id"),
        Some("Snapmaker U1 (0.4 nozzle)")
    );
    assert_eq!(
        path.setting("print_settings_id"),
        Some("0.20 Standard @Snapmaker U1 (0.4 nozzle)")
    );
    assert_eq!(
        path.setting("filament_settings_id"),
        Some("\"Generic PLA @U1 0.4 nozzle\"")
    );
    assert_eq!(path.count("PRINT_START"), 1);
    assert_eq!(path.count("PRINT_END"), 1);
    assert!(path.count("M83") > 0);
    assert_eq!(path.count("M82"), 0);
    assert!(path.count("T0") > 0);
    for unused_tool in ["T1", "T2", "T3"] {
        assert_eq!(path.count(unused_tool), 0);
    }
    assert_eq!(path.setting("filament_volume_type"), Some("standard"));
    // Orca's normalizer switches the effective tower off for one regular
    // filament with no smooth timelapse or wrapping detection. The input
    // process must still resolve with its stock value of 1.
    assert_eq!(path.setting("enable_prime_tower"), Some("0"));
    check_layers(gcode);
    check_vendor_start(gcode);
}

fn check_layers(gcode: &str) {
    let layers: Vec<_> = gcode.split("\n;LAYER_CHANGE\n").skip(1).collect();
    assert_eq!(layers.len(), 15);
    for (index, layer) in layers.into_iter().enumerate() {
        let height: f64 = layer
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(key, _)| *key == ";HEIGHT")
            .unwrap()
            .1
            .parse()
            .unwrap();
        assert_eq!(height, if index == 0 { 0.25 } else { 0.2 });
        assert_eq!(
            layer
                .lines()
                .filter(|line| words(line).eq(["G92", "E0"]))
                .count(),
            1
        );
    }

    let mut role = "";
    let mut deposited_box_wall = false;
    for line in gcode.lines() {
        if let Some((";TYPE", value)) = line.split_once(':') {
            role = value;
            assert_ne!(role, "Prime tower");
        } else if role == "Outer wall" {
            deposited_box_wall |= deposits_in_box(line);
        }
    }
    assert!(deposited_box_wall);
}

fn deposits_in_box(line: &str) -> bool {
    let mut tokens = words(line);
    if tokens.next() != Some("G1") {
        return false;
    }
    let number = |axis: char| {
        tokens
            .clone()
            .find_map(|word| word.strip_prefix(axis))
            .and_then(|value| value.parse::<f64>().ok())
    };
    number('E').is_some_and(|e| e > 0.0)
        && number('X').is_some_and(|x| (33.0..=43.0).contains(&x))
        && number('Y').is_some_and(|y| (27.0..=35.0).contains(&y))
}

fn check_vendor_start(gcode: &str) {
    assert!(gcode.lines().any(|line| words(line).eq(["M190", "S55"])));
    let mut mesh = gcode
        .lines()
        .map(words)
        .find(|tokens| tokens.clone().next() == Some("BED_MESH_CALIBRATE"))
        .unwrap();
    mesh.next();
    let arguments: BTreeMap<_, _> = mesh.map(|word| word.split_once('=').unwrap()).collect();
    let point = |key| {
        let (x, y) = arguments[key].split_once(',').unwrap();
        (x.parse::<f64>().unwrap(), y.parse::<f64>().unwrap())
    };
    let (min_x, min_y) = point("mesh_min");
    let (max_x, max_y) = point("mesh_max");
    assert!((3.0..=33.0).contains(&min_x) && (43.0..=267.0).contains(&max_x));
    assert!((3.0..=27.0).contains(&min_y) && (35.0..=267.0).contains(&max_y));
    assert_eq!(arguments["ALGORITHM"], "bicubic");
    assert_eq!(arguments["PROBE_COUNT"], "4,4");
}

fn words(line: &str) -> std::str::SplitAsciiWhitespace<'_> {
    line.split(';')
        .next()
        .unwrap_or_default()
        .split_ascii_whitespace()
}
