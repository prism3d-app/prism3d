//! A short-lived, non-privileged launcher applies isolation before executing
//! a packaged tool. Only release code supplies paths and native arguments.

mod lease;
mod policy;
mod resources;
#[cfg(test)]
mod tests;

use std::{
    ffi::{OsStr, OsString},
    io,
    os::unix::{
        fs::PermissionsExt,
        process::{CommandExt, ExitStatusExt},
    },
    path::{Path, PathBuf},
    process::{Command, ExitCode, ExitStatus, Stdio},
    time::Duration,
};

use prism3d_contracts::slicer_v2::{Failure, Unavailable};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;
use tokio::{
    process::Child,
    time::{Instant, sleep, sleep_until},
};

use resources::{Limits, Memory};

// Never let even the capability probe delay admission indefinitely.
const PROBE_LIMIT: Duration = Duration::from_secs(5);
// Bound the interval for detecting resident-memory pressure. The kernel
// enforces the address-space limit even if the supervisor is descheduled.
const SAMPLE_INTERVAL: Duration = Duration::from_millis(100);
const SETUP_FAILED: u8 = 125;
const LANDLOCK: u8 = 126;
const SECCOMP: u8 = 127;
const MISSING_TOOL: u8 = 124;

/// Paths from the trusted package, not a profile or an upload. The runtime
/// directory contains only the selected tool's libraries and resources.
#[derive(Clone, Serialize, Deserialize)]
pub struct Tool {
    pub executable: PathBuf,
    pub runtime: PathBuf,
    pub loader: PathBuf,
}

/// A verified installation. Each attempt still checks its own resources.
pub struct Sandbox {
    launcher: PathBuf,
    tool: Tool,
    scratch: PathBuf,
    limits: Limits,
}

/// Installation diagnostics belong to Workspace, not the versioned plate
/// contract. Missing accounting is not a shortage of memory for one model.
#[derive(Debug, Eq, PartialEq, thiserror::Error)]
pub enum ProbeError {
    #[error("Server slicing needs readable cgroup v2 memory accounting for Workspace.")]
    MemoryAccounting,
    #[error(transparent)]
    Policy(#[from] Failure),
}

/// The adapter may interpret the pinned CLI's exit codes, but never its raw logs.
#[derive(Debug, Eq, PartialEq, thiserror::Error)]
pub(crate) enum RunError {
    #[error(transparent)]
    Sandbox(#[from] Failure),
    #[error("the slicer exited unsuccessfully")]
    Exit(i32),
}

/// Isolated output directory. The trusted adapter verifies and streams the
/// selected file before dropping this handle. Never expose the path over HTTP.
pub struct ResultDirectory(TempDir);

impl ResultDirectory {
    #[cfg(test)]
    pub(crate) fn fixture(directory: TempDir) -> Self {
        Self(directory)
    }

    /// Open a single ordinary output file without following a replacement symlink.
    /// # Errors
    /// Refuses paths, special files and missing files.
    pub async fn open(&self, name: &OsStr) -> Result<tokio::fs::File, Failure> {
        if Path::new(name).file_name() != Some(name) {
            return Err(Failure::InvalidOutput);
        }
        let path = self.0.path().join(name);
        let file = tokio::fs::OpenOptions::new()
            .read(true)
            .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
            .open(path)
            .await
            .or(Err(Failure::InvalidOutput))?;
        if !file
            .metadata()
            .await
            .or(Err(Failure::InvalidOutput))?
            .is_file()
        {
            return Err(Failure::InvalidOutput);
        }
        Ok(file)
    }
}

#[derive(Serialize, Deserialize)]
struct Invocation {
    parent: u32,
    tool: Tool,
    input: PathBuf,
    limits: Limits,
    probe: bool,
}

impl Sandbox {
    /// Free space in both node and owner memory required just to start a plate.
    /// The adapter can show this alongside `Failure::Memory` without predicting
    /// how much a particular slice will consume.
    #[must_use]
    pub const fn minimum_free_mib(&self) -> u64 {
        self.limits.minimum_free_mib()
    }

    /// Test kernel enforcement in a child before advertising availability.
    /// # Errors
    /// A missing tool, unavailable policy or invalid scratch mount disables
    /// this adapter only. Never fall back to a direct invocation.
    pub async fn probe(
        launcher: PathBuf,
        tool: Tool,
        scratch: PathBuf,
        scratch_mib: u32,
    ) -> Result<Self, ProbeError> {
        let limits = Limits::new(scratch_mib)?;
        let sandbox = Self {
            launcher,
            tool,
            scratch,
            limits,
        };
        sandbox.test_policy().await?;
        Memory::probe().await?;
        Ok(sandbox)
    }

    async fn test_policy(&self) -> Result<(), Failure> {
        let dir = self.directory().await?;
        let mut child = self
            .spawn(self.tool.executable.clone(), &[], &dir, true, self.limits)
            .await?;
        let status = tokio::time::timeout(PROBE_LIMIT, child.child.wait())
            .await
            .or(Err(Failure::Timeout))?
            .or(Err(Failure::Stopped))?;
        Self::check_probe(status)
    }

    fn check_probe(status: ExitStatus) -> Result<(), Failure> {
        match status.code() {
            Some(0) => Ok(()),
            Some(code) if code == i32::from(MISSING_TOOL) => {
                Err(Failure::Unavailable(Unavailable::NotInstalled))
            }
            Some(code) if code == i32::from(LANDLOCK) => {
                Err(Failure::Unavailable(resources::landlock_reason()))
            }
            Some(code) if code == i32::from(SECCOMP) => {
                Err(Failure::Unavailable(Unavailable::Seccomp))
            }
            _ => Err(Failure::Unavailable(Unavailable::Isolation)),
        }
    }

    async fn directory(&self) -> Result<TempDir, Failure> {
        let scratch = self.scratch.clone();
        let limits = self.limits;
        tokio::task::spawn_blocking(move || {
            resources::check_scratch(&scratch, limits)?;
            tempfile::Builder::new()
                .prefix("plate-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in(scratch)
                .or(Err(Failure::DiskFull))
        })
        .await
        .or(Err(Failure::Stopped))?
    }

    async fn spawn<I: AsRef<Path> + Send + 'static>(
        &self,
        input: I,
        args: &[OsString],
        dir: &TempDir,
        probe: bool,
        limits: Limits,
    ) -> Result<lease::Running<I>, Failure> {
        let invocation = Invocation {
            parent: std::process::id(),
            tool: self.tool.clone(),
            input: input.as_ref().to_owned(),
            limits,
            probe,
        };
        let request = serde_json::to_string(&invocation).or(Err(Failure::InvalidInput))?;
        let mut command = tokio::process::Command::new(&self.launcher);
        command
            .env_clear()
            .current_dir(dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .arg(request)
            .args(args)
            .kill_on_drop(true);
        // PR_SET_PDEATHSIG tracks the spawning *thread*. Schedule on the
        // long-lived Workspace runtime even if a caller used Handle::block_on
        // from a temporary thread. Never spawn inside the blocking I/O pool
        // or use block_in_place on workers: the replacement thread can retire.
        tokio::spawn(async move {
            command
                .spawn()
                .map(|child| lease::Running::new(child, input))
        })
        .await
        .or(Err(Failure::Stopped))?
        .or(Err(Failure::Unavailable(Unavailable::NotInstalled)))
    }

    /// Run a pinned binary with a verified input, a private directory and
    /// only arguments generated by its trusted adapter. Dropping cancels it.
    /// # Errors
    /// Returns typed limit failures and never returns partial output.
    pub async fn run(
        &self,
        input: impl AsRef<Path> + Send + 'static,
        args: &[OsString],
    ) -> Result<ResultDirectory, Failure> {
        self.run_prepared(input, args, async |_, _| Ok(()))
            .await
            .map_err(|error| match error {
                RunError::Sandbox(failure) => failure,
                RunError::Exit(_) => Failure::Stopped,
            })
    }

    /// Let trusted adapter code populate the private directory before launch.
    /// The policy still grants the original leased input file read-only access.
    pub(crate) async fn run_prepared(
        &self,
        input: impl AsRef<Path> + Send + 'static,
        args: &[OsString],
        prepare: impl AsyncFnOnce(&Path, &Path) -> Result<(), Failure>,
    ) -> Result<ResultDirectory, RunError> {
        let dir = self.directory().await?;
        let memory = Memory::read().await?;
        let limits = memory.reserve(self.limits)?;
        prepare(input.as_ref(), dir.path()).await?;
        self.attempt(input, args, dir, limits).await
    }

    async fn attempt(
        &self,
        input: impl AsRef<Path> + Send + 'static,
        args: &[OsString],
        dir: TempDir,
        limits: Limits,
    ) -> Result<ResultDirectory, RunError> {
        let mut child = self.spawn(input, args, &dir, false, limits).await?;
        let result = supervise(&mut child.child, limits).await;
        if result.is_err() {
            let _stopped = child.child.kill().await;
        }
        let status = result?;
        classify(status, dir.path()).await?;
        Ok(ResultDirectory(dir))
    }
}

async fn supervise(child: &mut Child, limits: Limits) -> Result<ExitStatus, Failure> {
    let pid = child.id().ok_or(Failure::Stopped)?;
    let deadline = Instant::now() + limits.wall;
    loop {
        tokio::select! {
            biased;
            () = sleep_until(deadline) => return Err(Failure::Timeout),
            status = child.wait() => return status.or(Err(Failure::Stopped)),
            () = sleep(SAMPLE_INTERVAL) => {
                let sample = resources::monitor(pid, limits).await;
                if let Some(status) = after_sample(child, deadline, sample).await? {
                    return Ok(status);
                }
            }
        }
    }
}

async fn after_sample(
    child: &mut Child,
    deadline: Instant,
    sample: Result<Option<()>, Failure>,
) -> Result<Option<ExitStatus>, Failure> {
    // An observed overrun wins even if the child happens to have exited.
    if sample?.is_some() {
        return Ok(None);
    }
    // Only tolerate a missing resident sample if the child really exits
    // within the sampling cadence. Hard limits and the deadline stay in force.
    tokio::select! {
        biased;
        () = sleep_until(deadline) => Err(Failure::Timeout),
        status = child.wait() => status.map(Some).or(Err(Failure::Stopped)),
        () = sleep(SAMPLE_INTERVAL) => Err(Failure::Memory),
    }
}

async fn classify(status: ExitStatus, dir: &Path) -> Result<(), RunError> {
    let dir = dir.to_owned();
    let full = tokio::task::spawn_blocking(move || resources::full(&dir))
        .await
        .or(Err(Failure::Stopped))?;
    outcome(status, full)
}

fn outcome(status: ExitStatus, full: bool) -> Result<(), RunError> {
    // A full mount can leave a successfully closed but truncated output.
    if full {
        return Err(Failure::DiskFull.into());
    }
    if status.success() {
        return Ok(());
    }
    if let Some(code) = status.code() {
        return Err(RunError::Exit(code));
    }
    Err(match status.signal() {
        Some(nix::libc::SIGXCPU) => Failure::Cpu,
        Some(nix::libc::SIGXFSZ) => Failure::FileSize,
        _ => Failure::Stopped,
    }
    .into())
}

/// Single-threaded launcher entry point. This never runs in the owner process.
pub fn launch(mut args: impl Iterator<Item = OsString>) -> ExitCode {
    let Some(argument) = args.next() else {
        return ExitCode::from(SETUP_FAILED);
    };
    let Some(request) = argument
        .to_str()
        .and_then(|s| serde_json::from_str::<Invocation>(s).ok())
    else {
        return ExitCode::from(SETUP_FAILED);
    };
    start(request, args)
}

fn start(request: Invocation, args: impl Iterator<Item = OsString>) -> ExitCode {
    let Ok(dir) = std::env::current_dir() else {
        return ExitCode::from(SETUP_FAILED);
    };
    let mut cmd = Command::new(&request.tool.executable);
    cmd.env_clear()
        .env("HOME", &dir)
        .env("TMPDIR", &dir)
        .env("LD_LIBRARY_PATH", &request.tool.runtime)
        .env("MALLOC_ARENA_MAX", "2")
        .args(args);
    if policy::prepare(request.parent, request.limits).is_err() {
        return ExitCode::from(SETUP_FAILED);
    }
    match policy::files(&request.tool, &request.input, &dir) {
        Ok(()) => {}
        Err(policy::Error::Path(_)) => return ExitCode::from(MISSING_TOOL),
        Err(_) => return ExitCode::from(LANDLOCK),
    }
    if policy::syscalls().is_err() {
        return ExitCode::from(SECCOMP);
    }
    if request.probe {
        return ExitCode::SUCCESS;
    }
    let _error: io::Error = cmd.exec();
    ExitCode::from(SETUP_FAILED)
}
