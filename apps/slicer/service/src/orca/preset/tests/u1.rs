//! Data-only review of the stock tuple. Never stage these configs to Orca.

use std::{fs::File, io::Read, path::Path};

use prism3d_contracts::slicer_v2::{Maker, Target};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::super::{Catalog, PRESET_BYTES, Preset, UNSUPPORTED, config, disabled};
use crate::orca::hex;

const SOURCES: &str = "/opt/orca-proof/resources/profiles";
const CHAINS: &str = crate::orca::stock::SOURCE_PINS;

#[test]
#[ignore = "requires the exact v2.5.5 upstream profile JSON, not vendored in Prism3D"]
fn stock_u1_is_refused_by_the_current_catalog() {
    let [machine, process, filament]: [Value; 3] = ["machine", "process", "filament"]
        .into_iter()
        .zip(CHAINS.split("\n\n"))
        .map(|(kind, chain)| overlay(kind, chain))
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();

    let model = "Snapmaker U1";
    let printer = "Snapmaker U1 (0.4 nozzle)";
    let standard = "0.20 Standard @Snapmaker U1 (0.4 nozzle)";
    assert_eq!(machine["name"], printer);
    assert_eq!(machine["printer_model"], model);
    assert_eq!(
        machine["nozzle_diameter"],
        json!(["0.4", "0.4", "0.4", "0.4"])
    );
    assert_eq!(machine["gcode_flavor"], "klipper");
    assert_eq!(machine["default_print_profile"], standard);
    assert_eq!(process["name"], standard);
    assert_eq!(process["compatible_printers"], json!([printer]));
    assert_eq!(process["layer_height"], "0.2");
    assert_eq!(process["initial_layer_print_height"], "0.25");
    assert_eq!(process["enable_prime_tower"], "1");
    assert_eq!(process["prime_tower_width"], "30");
    assert_eq!(filament["name"], "Generic PLA @U1 0.4 nozzle");
    assert_eq!(filament["compatible_printers"], json!([printer]));

    for field in [
        "machine_start_gcode",
        "machine_end_gcode",
        "before_layer_change_gcode",
        "layer_change_gcode",
        "change_filament_gcode",
        "machine_pause_gcode",
    ] {
        assert!(!disabled(machine.get(field)), "{field}");
    }
    for field in ["filament_start_gcode", "filament_end_gcode"] {
        assert!(!disabled(filament.get(field)), "{field}");
    }
    for value in [&machine, &process, &filament] {
        assert!(value.get("post_process").is_none());
        assert!(value.get("plugins").is_none());
    }

    let [machine_json, process_json, filament_json] =
        [&machine, &process, &filament].map(|value| serde_json::to_vec(value).unwrap());
    // Check the template gate directly: the whole tuple would still be
    // refused for its four nozzles if only this gate were removed.
    assert!(matches!(config(&machine_json, "machine"), Err(UNSUPPORTED)));
    assert!(matches!(
        config(&filament_json, "filament"),
        Err(UNSUPPORTED)
    ));
    assert_eq!(config(&process_json, "process"), Ok(process));
    let preset = Preset {
        target: Target {
            maker: Maker::Other,
            model: model.into(),
            nozzle_microns: 400.try_into().unwrap(),
        },
        machine: machine_json.leak(),
        process: process_json.leak(),
        filament: filament_json.leak(),
    };
    assert!(matches!(Catalog::new(vec![preset]), Err(UNSUPPORTED)));
}

fn overlay(kind: &str, chain: &str) -> Value {
    // Overlay only declared JSON fields for this source audit. This does not
    // try to implement Orca's defaults, normalization or CLI variant mapping.
    let mut fields = Map::new();
    let mut parent = Value::Null;
    for line in chain.lines() {
        let (digest, name) = line.split_once("  ").unwrap();
        let mut bytes = Vec::new();
        File::open(Path::new(SOURCES).join(name))
            .unwrap_or_else(|error| panic!("{name}: {error}"))
            .take(u64::try_from(PRESET_BYTES + 1).unwrap())
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(hex(&Sha256::digest(&bytes)), digest, "{name}");
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["type"], kind, "{name}");
        assert_eq!(value["from"], "system", "{name}");
        assert_eq!(value["inherits"], parent, "{name}");
        parent = value["name"].clone();
        fields.extend(value.as_object().unwrap().clone());
    }
    fields.remove("inherits");
    Value::Object(fields)
}
