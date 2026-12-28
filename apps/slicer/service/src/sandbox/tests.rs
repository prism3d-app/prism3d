//! Execute the irreversible controls in an expendable child test process.

use std::{fs, io::ErrorKind, net::TcpListener, os::unix::net::UnixStream, process::Stdio};

use nix::sys::statfs::statfs;
use tokio::io::AsyncReadExt;

use super::*;

mod descriptors;

fn tool(executable: &str) -> Tool {
    #[cfg(target_arch = "x86_64")]
    let (runtime, loader) = ("/lib/x86_64-linux-gnu", "/lib64/ld-linux-x86-64.so.2");
    #[cfg(target_arch = "aarch64")]
    let (runtime, loader) = ("/lib/aarch64-linux-gnu", "/lib/ld-linux-aarch64.so.1");
    Tool {
        executable: executable.into(),
        runtime: runtime.into(),
        loader: loader.into(),
    }
}

fn limits() -> Limits {
    let mut limits = Limits::new(1024).unwrap();
    limits.cpu = Duration::from_secs(1);
    limits.address_space = 256 * 1024 * 1024;
    limits.file_bytes = 4096;
    limits
}

fn child(case: &str) -> ExitStatus {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("work")).unwrap();
    fs::write(root.path().join("input"), b"plate").unwrap();
    fs::write(root.path().join("private"), b"other").unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap());
    child
        .args(["--exact", "sandbox::tests::confined_child", "--nocapture"])
        .current_dir(root.path())
        .env_clear()
        .env("PRISM3D_TEST_PARENT", std::process::id().to_string())
        .env("PRISM3D_TEST_SANDBOX_CASE", case)
        .stdin(Stdio::null());
    if let Some(pattern) = std::env::var_os("LLVM_PROFILE_FILE") {
        child.env("LLVM_PROFILE_FILE", pattern);
    }
    let result = child.status().unwrap();
    assert_eq!(fs::read(root.path().join("private")).unwrap(), b"other");
    assert_eq!(fs::read(root.path().join("input")).unwrap(), b"plate");
    if result.success() && case == "policy" {
        assert_eq!(
            fs::read(root.path().join("work/result")).unwrap(),
            b"sliced"
        );
    }
    result
}

#[test]
fn confined_child() {
    let Ok(case) = std::env::var("PRISM3D_TEST_SANDBOX_CASE") else {
        return;
    };
    let parent = std::env::var("PRISM3D_TEST_PARENT")
        .unwrap()
        .parse()
        .unwrap();
    let tool = tool("/bin/true");
    let mut budget = limits();
    if case != "file" {
        // The unconfined test harness writes LLVM counters on process exit.
        budget.file_bytes = 64 * 1024 * 1024;
    }
    if matches!(
        case.as_str(),
        "probe" | "missing" | "bad_executable" | "orphan" | "inherited"
    ) {
        check_launcher(&case, parent, budget);
        return;
    }
    policy::prepare(parent, budget).unwrap();
    policy::files(&tool, Path::new("input"), Path::new("work")).unwrap();
    policy::syscalls().unwrap();
    match case.as_str() {
        "cpu" => loop {
            std::hint::spin_loop()
        },
        "file" => fs::write("work/oversized", [0_u8; 4097]).unwrap(),
        "policy" => check_policy(),
        "descriptors" => descriptors::check_kernel(),
        _ => unreachable!(),
    }
}

fn check_policy() {
    assert_eq!(fs::read("input").unwrap(), b"plate");
    assert_eq!(
        fs::write("input", b"x").unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert_eq!(
        fs::read("private").unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert_eq!(
        fs::write("private", b"x").unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert_eq!(
        TcpListener::bind(("127.0.0.1", 0)).unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert_eq!(
        UnixStream::pair().unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert_eq!(
        Command::new("/bin/true").status().unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    assert!(
        Vec::<u8>::new()
            .try_reserve_exact(512 * 1024 * 1024)
            .is_err()
    );
    std::thread::spawn(|| {
        fs::write("work/temporary", b"sliced").unwrap();
        fs::rename("work/temporary", "work/result").unwrap();
    })
    .join()
    .unwrap();
}

fn check_launcher(case: &str, parent: u32, budget: Limits) {
    let _open = (case == "inherited").then(|| fs::File::open("private").unwrap());
    let tool = tool(if case == "bad_executable" {
        "input"
    } else {
        "/bin/true"
    });
    let mut request = Invocation {
        parent,
        tool,
        input: "input".into(),
        limits: budget,
        probe: case == "probe",
    };
    if case == "missing" {
        request.input = "absent".into();
    }
    if case == "orphan" {
        request.parent = 0;
    }
    let argument = OsString::from(serde_json::to_string(&request).unwrap());
    let status = launch(std::iter::once(argument));
    let expected = match case {
        "probe" => ExitCode::SUCCESS,
        "missing" => ExitCode::from(MISSING_TOOL),
        _ => ExitCode::from(SETUP_FAILED),
    };
    assert_eq!(status, expected);
}

#[test]
fn a_probe_never_runs_a_tool_and_bad_paths_never_bypass_the_policy() {
    for case in ["probe", "missing", "bad_executable", "orphan", "inherited"] {
        assert!(child(case).success(), "{case}");
    }
    assert_eq!(launch(std::iter::empty()), ExitCode::from(SETUP_FAILED));
    assert_eq!(
        launch(std::iter::once("{".into())),
        ExitCode::from(SETUP_FAILED)
    );
}

#[test]
fn only_the_plate_and_scratch_are_accessible_and_allocations_are_bounded() {
    assert!(child("policy").success());
}

#[test]
fn a_sparse_cpu_assignment_is_respected_and_partial_landlock_is_not_enough() {
    use landlock::RulesetStatus;
    use nix::sched::CpuSet;

    let mut available = CpuSet::new();
    available.set(2).unwrap();
    assert_eq!(policy::worker_cpus(&available).unwrap(), available);
    available.set(5).unwrap();
    let pair = available;
    available.set(9).unwrap();
    assert_eq!(policy::worker_cpus(&available).unwrap(), pair);
    for (policy, flag) in [
        (RulesetStatus::PartiallyEnforced, true),
        (RulesetStatus::FullyEnforced, false),
    ] {
        assert!(matches!(
            policy::verify(policy, flag),
            Err(policy::Error::Partial)
        ));
    }
}

#[test]
fn the_kernel_stops_cpu_and_file_overruns() {
    assert_eq!(child("cpu").signal(), Some(nix::libc::SIGXCPU));
    assert_eq!(child("file").signal(), Some(nix::libc::SIGXFSZ));
}

#[test]
fn parent_identity_and_scratch_capacity_must_be_verified() {
    assert!(matches!(
        Limits::new(0),
        Err(Failure::Unavailable(Unavailable::Scratch))
    ));
    let mount = Path::new("/dev/shm");
    let actual = statfs(mount).unwrap();
    let mut budget = limits();
    budget.scratch = actual.blocks() * u64::try_from(actual.block_size()).unwrap();
    assert_eq!(resources::check_scratch(mount, budget), Ok(()));
    budget.scratch += 1;
    assert_eq!(
        resources::check_scratch(mount, budget),
        Err(Failure::Unavailable(Unavailable::Scratch))
    );
}

#[tokio::test]
async fn a_stalled_or_over_budget_child_is_stopped() {
    let mut child = tokio::process::Command::new("/bin/sleep")
        .arg("60")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut budget = limits();
    budget.wall = Duration::ZERO;
    assert_eq!(supervise(&mut child, budget).await, Err(Failure::Timeout));
    budget.wall = Duration::from_secs(10);
    budget.resident = 0;
    assert_eq!(supervise(&mut child, budget).await, Err(Failure::Memory));
    child.kill().await.unwrap();
}

#[tokio::test]
async fn output_is_a_single_ordinary_file_not_an_alias_or_path() {
    let dir = ResultDirectory(tempfile::tempdir().unwrap());
    fs::write(dir.0.path().join("result"), b"output").unwrap();
    std::os::unix::fs::symlink("result", dir.0.path().join("link")).unwrap();
    fs::create_dir(dir.0.path().join("folder")).unwrap();
    for name in ["link", "../result", "folder"] {
        assert!(matches!(
            dir.open(OsStr::new(name)).await,
            Err(Failure::InvalidOutput)
        ));
    }
    let mut bytes = Vec::new();
    dir.open(OsStr::new("result"))
        .await
        .unwrap()
        .read_to_end(&mut bytes)
        .await
        .unwrap();
    assert_eq!(bytes, b"output");
}

fn test_sandbox(launcher: &str) -> Sandbox {
    let mount = Path::new("/dev/shm");
    let actual = statfs(mount).unwrap();
    let mut limits = limits();
    limits.scratch = actual.blocks() * u64::try_from(actual.block_size()).unwrap();
    Sandbox {
        tool: tool("/bin/true"),
        launcher: launcher.into(),
        scratch: mount.into(),
        limits,
    }
}

#[tokio::test]
async fn policy_probe_errors_and_resource_failures_remain_distinct() {
    let absent = Sandbox::probe(
        "/no-launcher".into(),
        tool("/bin/true"),
        "/no-mount".into(),
        1024,
    )
    .await;
    assert!(matches!(
        absent,
        Err(ProbeError::Policy(Failure::Unavailable(
            Unavailable::Scratch
        )))
    ));
    assert_eq!(
        test_sandbox("/no-launcher").test_policy().await,
        Err(Failure::Unavailable(Unavailable::NotInstalled))
    );
    assert_eq!(
        test_sandbox("/bin/false").test_policy().await,
        Err(Failure::Unavailable(Unavailable::Isolation))
    );
    for (code, reason) in [
        (LANDLOCK, resources::landlock_reason()),
        (SECCOMP, Unavailable::Seccomp),
        (MISSING_TOOL, Unavailable::NotInstalled),
    ] {
        assert_eq!(
            Sandbox::check_probe(ExitStatus::from_raw(i32::from(code) << 8)),
            Err(Failure::Unavailable(reason))
        );
    }
    let good = test_sandbox("/bin/true");
    assert_eq!(good.test_policy().await, Ok(()));
    let dir = good.directory().await.unwrap();
    for (signal, error) in [
        (nix::libc::SIGXCPU, Failure::Cpu),
        (nix::libc::SIGXFSZ, Failure::FileSize),
        (nix::libc::SIGABRT, Failure::Stopped),
    ] {
        assert_eq!(
            classify(ExitStatus::from_raw(signal), dir.path()).await,
            Err(error.into())
        );
    }
    assert_eq!(classify(ExitStatus::from_raw(0), dir.path()).await, Ok(()));
    assert_eq!(
        outcome(ExitStatus::from_raw(0), true),
        Err(Failure::DiskFull.into())
    );
    assert_eq!(
        outcome(ExitStatus::from_raw(256), true),
        Err(Failure::DiskFull.into())
    );
}

#[tokio::test]
async fn only_a_successful_attempt_hands_off_its_private_directory() {
    let sandbox = test_sandbox("/bin/true");
    let input = Path::new("/bin/true");
    let dir = sandbox.directory().await.unwrap();
    let path = dir.path().to_owned();
    let result = sandbox.attempt(input, &[], dir, limits()).await.unwrap();
    assert_eq!(result.0.path(), path);
    drop(result);
    assert!(!path.exists());
    let sandbox = test_sandbox("/bin/false");
    let dir = sandbox.directory().await.unwrap();
    let path = dir.path().to_owned();
    assert!(matches!(
        sandbox.attempt(input, &[], dir, limits()).await,
        Err(RunError::Exit(1))
    ));
    assert!(!path.exists());
}

#[tokio::test]
async fn a_runaway_tool_is_reaped_before_its_directory_is_released() {
    let sandbox = test_sandbox("/usr/bin/yes");
    let mut budget = limits();
    budget.resident = 0;
    let dir = sandbox.directory().await.unwrap();
    let path = dir.path().to_owned();
    let stopped = sandbox.attempt(Path::new("input"), &[], dir, budget).await;
    assert!(matches!(stopped, Err(RunError::Sandbox(Failure::Memory))));
    assert!(!path.exists());
}

#[tokio::test]
async fn a_missing_sample_requires_a_real_exit_before_the_next_sample() {
    let mut done = tokio::process::Command::new("/bin/true").spawn().unwrap();
    let status = done.wait().await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(
        after_sample(&mut done, deadline, Ok(None)).await,
        Ok(Some(status))
    );
    assert_eq!(
        after_sample(&mut done, deadline, Ok(Some(()))).await,
        Ok(None)
    );
    assert_eq!(
        after_sample(&mut done, deadline, Err(Failure::Memory)).await,
        Err(Failure::Memory)
    );

    let mut running = tokio::process::Command::new("/bin/sleep")
        .arg("60")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    assert_eq!(
        after_sample(&mut running, Instant::now(), Ok(None)).await,
        Err(Failure::Timeout)
    );
    assert_eq!(
        after_sample(&mut running, deadline, Ok(None)).await,
        Err(Failure::Memory)
    );
    running.kill().await.unwrap();
}

#[tokio::test]
async fn admission_cannot_turn_a_failed_probe_into_an_unconfined_run() {
    let missing = Sandbox {
        scratch: "/no-mount".into(),
        ..test_sandbox("/bin/true")
    };
    let result = missing.run(Path::new("input"), &[]).await;
    assert!(matches!(
        result,
        Err(Failure::Unavailable(Unavailable::Scratch))
    ));
    let mut sandbox = test_sandbox("/bin/true");
    // An unrealistically small process ceiling must stop admission even on
    // a large build host. It must not start the otherwise successful tool.
    sandbox.limits.address_space = 1;
    let result = sandbox.run(Path::new("input"), &[]).await;
    assert_eq!(
        sandbox.minimum_free_mib(),
        1792 + sandbox.limits.scratch / (1024 * 1024)
    );
    assert!(matches!(result, Err(Failure::Memory)));
}
