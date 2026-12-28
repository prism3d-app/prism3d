use std::process::Command;

#[test]
fn the_operator_can_read_the_configured_address_before_the_workshop_is_initialized() {
    let directory = tempfile::tempdir().unwrap();
    let origin = "https://workshop.example:2443";
    let mut command = Command::new(env!("CARGO_BIN_EXE_prism3d"));
    command
        .env_clear()
        .env("PRISM3D_PUBLIC_URL", origin)
        .current_dir(directory.path())
        .arg("workshop-address");
    // Coverage output belongs to the runner, not the disposable installation.
    if let Some(profile) = std::env::var_os("LLVM_PROFILE_FILE") {
        command.env("LLVM_PROFILE_FILE", profile);
    }
    let output = command.output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    let text = String::from_utf8(output.stdout).unwrap();
    assert_eq!(text.lines().next(), Some(origin));
    assert_eq!(directory.path().read_dir().unwrap().count(), 0);
}
