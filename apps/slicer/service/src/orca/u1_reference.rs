//! Exercise the stock adapter and check its inputs against the native resolver.

mod toolpath;

use std::{
    ffi::OsString,
    path::{Path, PathBuf},
};

use prism3d_contracts::{
    slicer_v2::{Availability, Encoding, Engine, Failure, Output, Plate, PlateId, Settings},
    storage::{
        objects_v1::{ByteStream, Operation, StorageError},
        temporary_v1::Reader,
    },
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use test_support::slicer::{Prepared3mf, box_3mf, box_stl};
use tokio::io::AsyncReadExt;

use super::{Orca, hex, stock};
use crate::VerifiedInput;

const ROOT: &str = "/opt/orca-proof";
const SCRATCH: &str = "/run/slicer";
const LAUNCHER: &str = "/usr/local/bin/slicer-launch";
const LIMIT: u64 = 512 * 1024;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native OrcaSlicer runtime and isolated Linux container"]
async fn upstream_u1_slices_in_the_mandatory_sandbox() {
    let engine = engine().await;
    let input = tempfile::tempdir().unwrap();
    let stl = input.path().join("box.stl");
    tokio::fs::write(&stl, box_stl(3)).await.unwrap();
    let implicit = resolve(&engine, &stl, None).await;
    assert_eq!(implicit["default_bed_type"], stock::BED);
    assert_eq!(implicit["curr_bed_type"], "Cool Plate");
    let stock = resolve(&engine, &stl, Some(stock::BED)).await;
    check_resolved_settings(&stock).await;
    assert_empty();

    let bad = input.path().join("invalid.stl");
    tokio::fs::write(&bad, b"not a mesh").await.unwrap();
    assert!(matches!(
        invoke(&engine, bad, Encoding::Stl).await,
        Err(Failure::Stopped | Failure::InvalidInput)
    ));
    assert_empty();

    let output = invoke(&engine, stl, Encoding::Stl).await.unwrap();
    let gcode = read_result(output).await;
    toolpath::check(&gcode);
    println!(
        "stock fixture toolpath SHA-256: {}",
        hex(&Sha256::digest(gcode))
    );
    assert_empty();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native OrcaSlicer runtime and isolated Linux container"]
async fn upstream_u1_slices_only_checked_prepared_3mf() {
    let engine = engine().await;
    let input = tempfile::tempdir().unwrap();
    let bad = input.path().join("vendor-settings");
    tokio::fs::write(&bad, box_3mf(3, Prepared3mf::VendorSettings).unwrap())
        .await
        .unwrap();
    assert!(matches!(
        invoke(&engine, bad, Encoding::ThreeMf).await,
        Err(Failure::InvalidInput)
    ));
    assert_empty();

    let original = input.path().join("plate-lease");
    let bytes = box_3mf(3, Prepared3mf::GeometryOnly).unwrap();
    tokio::fs::write(&original, &bytes).await.unwrap();
    let output = invoke(&engine, original.clone(), Encoding::ThreeMf)
        .await
        .unwrap();
    assert_eq!(tokio::fs::read(original).await.unwrap(), bytes);
    let gcode = read_result(output).await;
    toolpath::check(&gcode);
    println!(
        "prepared 3MF input SHA-256: {}",
        hex(&Sha256::digest(bytes))
    );
    println!(
        "prepared 3MF toolpath SHA-256: {}",
        hex(&Sha256::digest(gcode))
    );
    assert_empty();
}

async fn invoke(engine: &Orca, path: PathBuf, encoding: Encoding) -> Result<Output, Failure> {
    let bytes = tokio::fs::read(&path).await.unwrap();
    let plate = Plate {
        id: PlateId(uuid::Uuid::new_v4()),
        target: stock::target(),
        settings: Settings::OrcaSlicer(stock::profiles()),
        encoding,
        input_bytes: u64::try_from(bytes.len()).unwrap(),
        sha256: Sha256::digest(&bytes).into(),
        input: VerifiedInput(Box::new(FixtureLease {
            file: tokio::fs::File::open(&path).await.unwrap(),
            path,
        })),
    };
    assert!(matches!(
        engine.availability(&plate.target, &plate.settings),
        Availability::Available { version } if version.starts_with("2.5.5+")
    ));
    engine.slice(plate, &|_| {}).await
}

struct FixtureLease {
    path: PathBuf,
    file: tokio::fs::File,
}

impl ByteStream for FixtureLease {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Operation<'a, usize> {
        Box::pin(async move {
            self.file
                .read(buffer)
                .await
                .map_err(|_| StorageError::Unverified)
        })
    }
}

impl Reader for FixtureLease {
    fn path(&self) -> &Path {
        &self.path
    }
}

async fn read_result(mut output: Output) -> String {
    assert!(output.size <= LIMIT);
    let mut data = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let count = output.stream.read(&mut buffer).await.unwrap();
        if count == 0 {
            break;
        }
        data.extend(&buffer[..count]);
        assert!(u64::try_from(data.len()).unwrap() <= output.size);
    }
    assert_eq!(u64::try_from(data.len()).unwrap(), output.size);
    String::from_utf8(data).unwrap()
}

async fn resolve(engine: &Orca, stl: &Path, bed: Option<&str>) -> Value {
    let mut args = Vec::from(["--datadir", ".", "--outputdir", "."].map(OsString::from));
    args.extend(stock::profile_arguments(
        &Path::new(ROOT).join("resources/profiles"),
    ));
    if let Some(bed) = bed {
        args.extend(["--curr-bed-type", bed].map(OsString::from));
    }
    args.extend(
        [
            "--arrange",
            "0",
            "--orient",
            "0",
            "--export-settings",
            "u1.json",
            "--",
        ]
        .map(OsString::from),
    );
    args.push(stl.into());
    let output = engine.sandbox.run(stl.to_path_buf(), &args).await.unwrap();
    let mut json = String::new();
    output
        .open("u1.json".as_ref())
        .await
        .unwrap()
        .take(LIMIT + 1)
        .read_to_string(&mut json)
        .await
        .unwrap();
    assert!(u64::try_from(json.len()).unwrap() <= LIMIT);
    if bed.is_some() {
        println!("resolved settings SHA-256: {}", hex(&Sha256::digest(&json)));
    }
    serde_json::from_str(&json).unwrap()
}

async fn check_resolved_settings(settings: &Value) {
    assert_eq!(settings["printer_settings_id"], "Snapmaker U1 (0.4 nozzle)");
    assert_eq!(
        settings["print_settings_id"],
        "0.20 Standard @Snapmaker U1 (0.4 nozzle)"
    );
    assert_eq!(
        settings["filament_settings_id"],
        json!(["Generic PLA @U1 0.4 nozzle"])
    );
    assert_eq!(
        settings["nozzle_diameter"],
        json!(["0.4", "0.4", "0.4", "0.4"])
    );
    assert_eq!(settings["use_relative_e_distances"], "1");
    assert_eq!(settings["enable_prime_tower"], "1");
    assert_eq!(settings["layer_height"], "0.2");
    assert_eq!(settings["initial_layer_print_height"], "0.25");
    assert_eq!(settings["curr_bed_type"], stock::BED);
    assert_eq!(
        settings["printable_area"],
        json!(["0.5x1", "270.5x1", "270.5x271", "0.5x271"])
    );
    assert_eq!(settings["printable_height"], "270.05");
    assert_eq!(settings["gcode_flavor"], "klipper");
    assert_eq!(settings["print_sequence"], "by layer");
    assert_eq!(settings["textured_plate_temp_initial_layer"], json!(["55"]));
    assert_eq!(
        settings["nozzle_temperature_initial_layer"],
        json!(["220", "220"])
    );
    assert_eq!(settings["post_process"], json!([]));
    let machine =
        Path::new(ROOT).join("resources/profiles/Snapmaker/machine/Snapmaker U1 (0.4 nozzle).json");
    let machine: Value = serde_json::from_slice(&tokio::fs::read(machine).await.unwrap()).unwrap();
    for key in [
        "machine_start_gcode",
        "machine_end_gcode",
        "before_layer_change_gcode",
        "layer_change_gcode",
        "change_filament_gcode",
        "machine_pause_gcode",
    ] {
        assert_eq!(settings[key], machine[key], "{key}");
    }
}

fn assert_empty() {
    assert!(Path::new(SCRATCH).read_dir().unwrap().next().is_none());
}

async fn engine() -> Orca {
    Orca::probe_stock_u1(LAUNCHER.into(), ROOT.into(), SCRATCH.into(), 256)
        .await
        .expect("the stock runtime and mandatory sandbox must pass their probes")
}
