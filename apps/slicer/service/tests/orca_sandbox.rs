//! Opt-in compatibility test for the official OrcaSlicer executable.
//! Run only in the disposable Linux environment described in the contributor docs.

#![cfg(target_os = "linux")]

use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

use prism3d_contracts::slicer_v2::Failure;
use slicer_service::sandbox::{ResultDirectory, Sandbox, Tool};
use tokio::io::AsyncReadExt;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the pinned native OrcaSlicer runtime and an isolated Linux container"]
async fn direct_orca_slices_and_recovers_in_the_mandatory_sandbox() {
    let scratch = PathBuf::from("/run/slicer");
    let root = PathBuf::from("/opt/orca-proof");
    let sandbox = Sandbox::probe(
        env!("CARGO_BIN_EXE_slicer-launch").into(),
        Tool {
            executable: root.join("bin/orca-slicer"),
            runtime: root,
            loader: loader().into(),
        },
        scratch.clone(),
        256,
    )
    .await
    .expect("the mandatory sandbox must pass its policy and accounting probes");

    let inputs = tempfile::tempdir().unwrap();
    let invalid = inputs.path().join("invalid.stl");
    let valid = inputs.path().join("object-id");
    let alias = inputs.path().join("box.stl");
    tokio::fs::write(&invalid, "not a mesh").await.unwrap();
    tokio::fs::write(&valid, box_stl()).await.unwrap();
    // Storage names objects by ID. Only the fixture owner creates the name
    // that selects Orca's STL loader; Landlock still grants the one input.
    tokio::fs::symlink(&valid, &alias).await.unwrap();
    let failure = match slice(&sandbox, &invalid, &invalid).await {
        Ok(output) => output.open(OsStr::new("plate_1.gcode")).await.unwrap_err(),
        Err(failure) => failure,
    };
    assert!(
        matches!(failure, Failure::Stopped | Failure::InvalidOutput),
        "{failure:?}"
    );
    assert_empty(&scratch);

    let output = slice(&sandbox, &valid, &alias)
        .await
        .expect("slice the fixture");
    let gcode = successful_gcode(&output).await;
    assert!(gcode.contains("OrcaSlicer 2.5.5"));
    assert!(!gcode.lines().any(|line| line.starts_with("G28")));
    assert!(
        gcode
            .lines()
            .any(|line| line.starts_with("G1 X") && line.contains(" E"))
    );
    drop(output);
    assert_empty(&scratch);
}

fn loader() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "/lib/ld-linux-aarch64.so.1",
        "x86_64" => "/lib64/ld-linux-x86-64.so.2",
        arch => panic!("no pinned native OrcaSlicer artifact for {arch}"),
    }
}

async fn slice(sandbox: &Sandbox, input: &Path, name: &Path) -> Result<ResultDirectory, Failure> {
    // This is a geometry-only runtime proof, not a printer profile. Absolute
    // extrusion avoids needing a custom layer-change reset for the fixture.
    let argv = [
        "--datadir",
        ".",
        "--outputdir",
        ".",
        "--arrange",
        "1",
        "--slice",
        "1",
        "--use-relative-e-distances=0",
        "--enable-prime-tower=0",
        "--machine-start-gcode",
        "",
        "--machine-end-gcode",
        "",
        "--before-layer-change-gcode",
        "",
        "--layer-change-gcode",
        "",
        "--filament-start-gcode",
        "\"\"",
        "--filament-end-gcode",
        "\"\"",
        "--",
    ];
    let mut argv: Vec<_> = argv.into_iter().map(OsString::from).collect();
    argv.push(name.into());
    sandbox.run(input.to_owned(), &argv).await
}

async fn successful_gcode(output: &ResultDirectory) -> String {
    let file = output.open(OsStr::new("plate_1.gcode")).await.unwrap();
    let limit = 256 * 1024;
    let mut gcode = String::new();
    let read = file
        .take(limit + 1)
        .read_to_string(&mut gcode)
        .await
        .unwrap();
    assert!(u64::try_from(read).unwrap() <= limit);
    gcode
}

fn assert_empty(scratch: &Path) {
    assert!(scratch.read_dir().unwrap().next().is_none());
}

fn box_stl() -> Vec<u8> {
    let vertices = [
        [0.0_f32, 0.0, 0.0],
        [10.0, 0.0, 0.0],
        [10.0, 8.0, 0.0],
        [0.0, 8.0, 0.0],
        [0.0, 0.0, 3.0],
        [10.0, 0.0, 3.0],
        [10.0, 8.0, 3.0],
        [0.0, 8.0, 3.0],
    ];
    let faces = [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [1, 2, 6, 5],
        [2, 3, 7, 6],
        [3, 0, 4, 7],
    ];
    let mut stl = vec![0; 80];
    stl.extend(12_u32.to_le_bytes());
    for triangle in faces
        .into_iter()
        .flat_map(|[a, b, c, d]| [[a, b, c], [a, c, d]])
    {
        stl.extend([0; 12]); // Normal inferred from the triangle winding.
        for index in triangle {
            stl.extend(vertices[index].into_iter().flat_map(f32::to_le_bytes));
        }
        stl.extend(0_u16.to_le_bytes());
    }
    stl
}
