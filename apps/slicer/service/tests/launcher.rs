//! Exercise the actual one-shot program, not just the policy builders.

use std::process::Command;

const LAUNCHER: &str = env!("CARGO_BIN_EXE_slicer-launch");

#[test]
fn no_cli_can_start_without_an_invocation() {
    let status = Command::new(LAUNCHER).status().unwrap();
    assert!(!status.success());
}

#[cfg(target_os = "linux")]
#[test]
fn launcher_executes_only_the_selected_tool_and_returns_its_exact_output() {
    let root = tempfile::tempdir().unwrap();
    let input = root.path().join("input");
    let private = root.path().join("private");
    let output = root.path().join("out");
    std::fs::create_dir(&output).unwrap();
    std::fs::write(&input, b"selected").unwrap();
    std::fs::write(&private, b"unrelated").unwrap();
    #[cfg(target_arch = "x86_64")]
    let (runtime, loader) = ("/lib/x86_64-linux-gnu", "/lib64/ld-linux-x86-64.so.2");
    #[cfg(target_arch = "aarch64")]
    let (runtime, loader) = ("/lib/aarch64-linux-gnu", "/lib/ld-linux-aarch64.so.1");
    // The real launcher receives this descriptor only from the trusted owner.
    let invocation = serde_json::json!({
        "parent":std::process::id(),
        "tool":{"executable":"/usr/bin/cp","runtime":runtime,"loader":loader},
        "input":input,
        "limits":{"cpu":{"secs":5,"nanos":0},"wall":{"secs":30,"nanos":0},
            "address_space":268435456,"resident":67108864,"file_bytes":4194304,"scratch":16777216},
        "probe":false,
    });
    let run = |path: &std::path::Path| {
        Command::new(LAUNCHER)
            .current_dir(&output)
            .arg(invocation.to_string())
            .arg(path)
            .arg("plate")
            .status()
            .unwrap()
    };
    assert!(run(&input).success());
    assert!(!run(&private).success());
    assert_eq!(std::fs::read(output.join("plate")).unwrap(), b"selected");
}
