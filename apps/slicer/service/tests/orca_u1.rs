//! Test-only reference against the pinned upstream resolver. No job or printer.

#![cfg(target_os = "linux")]

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fmt::Write as _,
    path::{Path, PathBuf},
};

use prism3d_contracts::slicer_v2::Failure;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use slicer_service::sandbox::{ResultDirectory, Sandbox, Tool};
use test_support::slicer::{Toolpath, box_stl};
use tokio::io::AsyncReadExt;

const ROOT: &str = "/opt/orca-proof";
const SCRATCH: &str = "/run/slicer";
const STOCK_BED: &str = "Textured PEI Plate";
const MACHINE: &str = "Snapmaker/machine/Snapmaker U1 (0.4 nozzle).json";
const PROCESS: &str = "Snapmaker/process/0.20 Standard @Snapmaker U1 (0.4 nozzle).json";
const FILAMENT: &str = "Snapmaker/filament/Generic PLA @U1 0.4 nozzle.json";
const SOURCES: &str = include_str!("../src/orca/preset/tests/u1.sha256");
const INDEXES: &str = "\
6af0555d8d318aaa0b0d26043e2d8cb2a75eaa237b53ba7895c62b7d3bfede0b  Snapmaker.json
bb94a2b801a171301b8e9ad1f47ca4ddf2102be7372bb265ccf25a5c08b258b2  OrcaFilamentLibrary.json
b9897d0d76d9258a728c51cb3ed213d6d477ff6ad33b5184031daa7551422fbe  Snapmaker/machine/Snapmaker U1.json";

#[derive(Clone, Copy)]
enum Action {
    ReadCliDefaults,
    ReadStock,
    Slice,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native OrcaSlicer runtime and isolated Linux container"]
async fn upstream_u1_slices_in_the_mandatory_sandbox() {
    let sandbox = verified_sandbox().await;
    let input = tempfile::tempdir().unwrap();
    let stl = input.path().join("box.stl");
    tokio::fs::write(&stl, box_stl(3)).await.unwrap();
    let implicit = resolve(&sandbox, &stl, Action::ReadCliDefaults).await;
    assert_eq!(implicit["default_bed_type"], STOCK_BED);
    assert_eq!(implicit["curr_bed_type"], "Cool Plate");
    assert_empty();
    let stock = resolve(&sandbox, &stl, Action::ReadStock).await;
    check_resolved_settings(&stock).await;
    assert_empty();

    let bad = input.path().join("invalid.stl");
    tokio::fs::write(&bad, b"not a mesh").await.unwrap();
    assert!(matches!(
        sandbox
            .run(bad.clone(), &arguments(&bad, Action::Slice))
            .await,
        Err(Failure::Stopped)
    ));
    assert_empty();

    let output = sandbox
        .run(stl.clone(), &arguments(&stl, Action::Slice))
        .await
        .expect("the reviewed stock tuple slices the original box fixture");
    let gcode = read(&output, "plate_1.gcode").await;
    check_u1_toolpath(&gcode);
    println!(
        "stock fixture toolpath SHA-256: {}",
        hex(&Sha256::digest(&gcode))
    );
    drop(output);
    assert_empty();
}

async fn resolve(sandbox: &Sandbox, stl: &Path, action: Action) -> Value {
    let output = sandbox
        .run(stl.to_path_buf(), &arguments(stl, action))
        .await
        .expect("Orca must resolve the stock tuple in the sandbox");
    let json = read(&output, "u1.json").await;
    if matches!(action, Action::ReadStock) {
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
    assert_eq!(settings["curr_bed_type"], STOCK_BED);
    assert_eq!(
        settings["printable_area"],
        json!(["0.5x1", "270.5x1", "270.5x271", "0.5x271"])
    );
    assert_eq!(settings["printable_height"], "270.05");
    assert_eq!(settings["gcode_flavor"], "klipper");
    assert_eq!(settings["print_sequence"], "by layer");
    assert_eq!(settings["textured_plate_temp_initial_layer"], json!(["55"]));
    // The selected filament has one logical slot and two temperature slots:
    // its Standard and High Flow data on the same physical tool family.
    assert_eq!(
        settings["nozzle_temperature_initial_layer"],
        json!(["220", "220"])
    );
    assert_eq!(settings["post_process"], json!([]));
    let machine: Value =
        serde_json::from_slice(&tokio::fs::read(profiles().join(MACHINE)).await.unwrap()).unwrap();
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

fn check_u1_toolpath(gcode: &str) {
    let path = Toolpath(gcode);
    assert_eq!(path.orca_version(), Some("2.5.5"));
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

fn assert_empty() {
    assert!(Path::new(SCRATCH).read_dir().unwrap().next().is_none());
}

fn profiles() -> PathBuf {
    Path::new(ROOT).join("resources/profiles")
}

async fn verified_sandbox() -> Sandbox {
    let (loader, elf) = match std::env::consts::ARCH {
        "aarch64" => (
            "/lib/ld-linux-aarch64.so.1",
            "f75199256a7be00bd3c318b6fac80d44294090ea818058b5378b1f46c183a74d",
        ),
        "x86_64" => (
            "/lib64/ld-linux-x86-64.so.2",
            "5f27be4dc9acec221933c8b96061164b14c60a9b440fcc8bbe9083db90bd82c4",
        ),
        arch => panic!("no pinned native OrcaSlicer artifact for {arch}"),
    };
    let executable = Path::new(ROOT).join("bin/orca-slicer");
    verify_digest(&executable, elf).await;
    let mut files = BTreeSet::new();
    for line in SOURCES
        .lines()
        .chain(INDEXES.lines())
        .filter(|s| !s.is_empty())
    {
        let (digest, name) = line.split_once("  ").unwrap();
        let path = profiles().join(name);
        verify_digest(&path, digest).await;
        assert!(files.insert(path));
    }
    assert_exact_profile_tree(files).await;
    Sandbox::probe(
        env!("CARGO_BIN_EXE_slicer-launch").into(),
        Tool {
            executable,
            runtime: ROOT.into(),
            loader: loader.into(),
        },
        SCRATCH.into(),
        256,
    )
    .await
    .expect("the mandatory sandbox must pass its policy and accounting probes")
}

async fn assert_exact_profile_tree(mut files: BTreeSet<PathBuf>) {
    let mut dirs = vec![profiles()];
    while let Some(dir) = dirs.pop() {
        let mut entries = tokio::fs::read_dir(dir).await.unwrap();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            let kind = entry.file_type().await.unwrap();
            let path = entry.path();
            if kind.is_dir() {
                dirs.push(path);
            } else {
                // In particular, do not let a compiled preset cache or
                // another vendor's tree change the CLI's resolved inputs.
                assert!(kind.is_file() && files.remove(&path), "{path:?}");
            }
        }
    }
    assert!(files.is_empty(), "{files:?}");
}

async fn verify_digest(path: &Path, digest: &str) {
    let mut file = tokio::fs::File::open(path).await.unwrap();
    let mut hasher = Sha256::new();
    let mut bytes = vec![0; 64 * 1024];
    loop {
        let count = file.read(&mut bytes).await.unwrap();
        if count == 0 {
            break;
        }
        hasher.update(&bytes[..count]);
    }
    assert_eq!(hex(&hasher.finalize()), digest, "{path:?}");
}

fn hex(bytes: &[u8]) -> String {
    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(hex, "{byte:02x}").unwrap();
    }
    hex
}

fn arguments(mesh: &Path, action: Action) -> Vec<OsString> {
    let path = |name| {
        profiles()
            .join(name)
            .into_os_string()
            .into_string()
            .unwrap()
    };
    let settings = format!("{};{}", path(MACHINE), path(PROCESS));
    let filament = path(FILAMENT);
    let mut args: Vec<_> = [
        "--datadir",
        ".",
        "--outputdir",
        ".",
        "--load-settings",
        &settings,
        "--load-filaments",
        &filament,
        "--arrange",
        "0",
        "--orient",
        "0",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    // Native CLI source resolution preserves default_bed_type but does not
    // apply it to curr_bed_type. Select the reviewed machine's exact stock
    // surface instead of silently using the native CLI's generic bed.
    if !matches!(action, Action::ReadCliDefaults) {
        args.extend(["--curr-bed-type", STOCK_BED].map(OsString::from));
    }
    args.extend(
        match action {
            Action::ReadCliDefaults | Action::ReadStock => ["--export-settings", "u1.json"],
            Action::Slice => ["--slice", "1"],
        }
        .map(OsString::from),
    );
    args.push("--".into());
    args.push(mesh.into());
    args
}

async fn read(output: &ResultDirectory, name: &str) -> String {
    const LIMIT: u64 = 512 * 1024;
    let mut text = String::new();
    output
        .open(name.as_ref())
        .await
        .unwrap()
        .take(LIMIT + 1)
        .read_to_string(&mut text)
        .await
        .unwrap();
    assert!(u64::try_from(text.len()).unwrap() <= LIMIT);
    text
}
