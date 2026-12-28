//! One-shot, unprivileged adapter, not a network service.

fn main() -> std::process::ExitCode {
    #[cfg(target_os = "linux")]
    return slicer_service::sandbox::launch(std::env::args_os().skip(1));
    #[cfg(not(target_os = "linux"))]
    std::process::ExitCode::FAILURE
}
