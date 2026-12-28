//! Applied by the single-threaded launcher, never by a Workspace runtime thread.

use std::{fs, io, path::Path};

use landlock::{
    ABI, Access, AccessFs, CompatLevel, Compatible, PathBeneath, PathFd, Ruleset, RulesetAttr,
    RulesetCreatedAttr, RulesetStatus,
};
use libseccomp::{ScmpAction, ScmpArgCompare, ScmpCompareOp, ScmpFilterContext, ScmpSyscall};
use nix::{
    libc,
    sched::{CpuSet, sched_getaffinity, sched_setaffinity},
    sys::{
        prctl,
        resource::{Resource, setrlimit},
        signal::Signal,
    },
    unistd::{Pid, getppid},
};

use super::{Limits, Tool};

#[derive(Debug, thiserror::Error)]
pub(super) enum Error {
    #[error("could not open a sandbox resource")]
    Path(#[from] landlock::PathFdError),
    #[error("Landlock ABI 3 or newer must be enabled")]
    Landlock(#[from] landlock::RulesetError),
    #[error("the kernel did not enforce all file restrictions")]
    Partial,
    #[error("could not enforce the slicer syscall policy")]
    Filter(#[from] libseccomp::error::SeccompError),
    #[error("could not enforce resource limits")]
    Limit(#[from] nix::errno::Errno),
    #[error("could not verify launcher process")]
    Process(#[from] io::Error),
    #[error("unexpected parent or inherited handle")]
    Inherited,
}

// Untrusted work cannot inherit even a read-only descriptor: Landlock does
// not mediate reads through a descriptor opened before the policy was applied.
pub(super) fn prepare(parent: u32, limits: Limits) -> Result<(), Error> {
    prctl::set_pdeathsig(Signal::SIGKILL)?;
    if u32::try_from(getppid().as_raw()) != Ok(parent) {
        return Err(Error::Inherited);
    }
    // Collect paths, not DirEntry handles: the descriptor for the enumeration
    // itself must be closed before checking which handles are still open.
    let descriptors = fs::read_dir("/proc/self/fd")?
        .map(|entry| entry.map(|e| e.path()))
        .collect::<io::Result<Vec<_>>>()?;
    for path in descriptors {
        let name = path.file_name().and_then(|s| s.to_str());
        if !matches!(name, Some("0" | "1" | "2"))
            && !fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
        {
            return Err(Error::Inherited);
        }
    }
    // Prefer losing this expendable process if an unrelated allocation races
    // the parent checks. Hard address-space and scratch caps are independent.
    fs::write("/proc/self/oom_score_adj", "1000")?;
    prctl::set_no_new_privs()?;
    limit_parallelism()?;
    hard_limits(limits)?;
    Ok(())
}

fn limit_parallelism() -> Result<(), Error> {
    // Keep CPU time and concurrent runnable threads independently bounded.
    // Pick from the caller's actual cpuset; containers may not include CPU 0.
    let current = Pid::from_raw(0);
    let available = sched_getaffinity(current)?;
    sched_setaffinity(current, &worker_cpus(&available)?)?;
    Ok(())
}

pub(super) fn worker_cpus(available: &CpuSet) -> Result<CpuSet, Error> {
    let mut use_cpus = CpuSet::new();
    let mut count = 0;
    for index in 0..CpuSet::count() {
        if available.is_set(index)? {
            use_cpus.set(index)?;
            count += 1;
        }
        if count == 2 {
            break;
        }
    }
    Ok(use_cpus)
}

fn hard_limits(limits: Limits) -> Result<(), Error> {
    for (resource, limit) in [
        (Resource::RLIMIT_AS, limits.address_space),
        (Resource::RLIMIT_FSIZE, limits.file_bytes),
        (Resource::RLIMIT_CORE, 0),
        (Resource::RLIMIT_NOFILE, 128),
        // Linux counts all threads of this real UID, including Workspace
        // and unrelated containers without separate user namespaces.
        (Resource::RLIMIT_NPROC, 1024),
    ] {
        setrlimit(resource, limit, limit)?;
    }
    let cpu = limits.cpu.as_secs();
    setrlimit(Resource::RLIMIT_CPU, cpu, cpu.saturating_add(1))?;
    Ok(())
}

pub(super) fn files(tool: &Tool, input: &Path, scratch: &Path) -> Result<(), Error> {
    let access = AccessFs::from_all(ABI::V3);
    let read = AccessFs::ReadFile | AccessFs::ReadDir;
    let execute = AccessFs::ReadFile | AccessFs::Execute;
    let write = read
        | AccessFs::WriteFile
        | AccessFs::Truncate
        | AccessFs::MakeReg
        | AccessFs::MakeDir
        | AccessFs::RemoveDir
        | AccessFs::RemoveFile
        | AccessFs::Refer;
    let mut rules = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(access)?
        .create()?;
    for (path, rights) in [
        (tool.executable.as_path(), execute),
        (tool.runtime.as_path(), read),
        (tool.loader.as_path(), execute),
        (input, AccessFs::ReadFile.into()),
        (scratch, write),
    ] {
        rules = rules.add_rule(PathBeneath::new(PathFd::new(path)?, rights))?;
    }
    let status = rules.restrict_self()?;
    verify(status.ruleset, status.no_new_privs)
}

pub(super) fn verify(status: RulesetStatus, no_new_privileges: bool) -> Result<(), Error> {
    if status != RulesetStatus::FullyEnforced || !no_new_privileges {
        return Err(Error::Partial);
    }
    Ok(())
}

// Default-deny includes every socket family, io_uring, process inspection,
// signals to other processes, namespace changes, device control, hard links,
// symlinks and changes to the limits. Landlock restricts the paths of open,
// rename and exec. Permit only glibc's thread form of clone.
const ALLOWED: &[&str] = &[
    "read",
    "readv",
    "pread64",
    "write",
    "writev",
    "pwrite64",
    "close",
    // Language runtimes check the three standard descriptors on startup.
    "ppoll",
    "lseek",
    "openat",
    "newfstatat",
    "fstat",
    "statx",
    "statfs",
    "fstatfs",
    "faccessat",
    "faccessat2",
    "readlinkat",
    "getdents64",
    "getcwd",
    "mkdirat",
    "unlinkat",
    "renameat",
    "renameat2",
    "fsync",
    "fdatasync",
    "ftruncate",
    "brk",
    "mmap",
    "mprotect",
    "munmap",
    "madvise",
    "mremap",
    "rt_sigaction",
    "rt_sigprocmask",
    "rt_sigreturn",
    "sigaltstack",
    "restart_syscall",
    "set_robust_list",
    "set_tid_address",
    "rseq",
    "futex",
    "sched_getaffinity",
    "sched_yield",
    "getpid",
    "getppid",
    "gettid",
    "getuid",
    "geteuid",
    "getgid",
    "getegid",
    "uname",
    "getrandom",
    "clock_gettime",
    "gettimeofday",
    "clock_nanosleep",
    "nanosleep",
    "getrusage",
    "execve",
    "exit",
    "exit_group",
];

// Even an ordinary file descriptor can be used to request asynchronous
// signals to another process. No owner, lease, notification or ioctl
// operations. F_SETFL is handled separately to reject O_ASYNC as well.
pub(super) const FILE_COMMANDS: &[i32] = &[
    libc::F_GETFD,
    libc::F_SETFD,
    libc::F_GETFL,
    libc::F_DUPFD,
    libc::F_DUPFD_CLOEXEC,
    libc::F_GETLK,
    libc::F_SETLK,
    libc::F_SETLKW,
    libc::F_OFD_GETLK,
    libc::F_OFD_SETLK,
    libc::F_OFD_SETLKW,
];

fn descriptor_rules(filter: &mut ScmpFilterContext) -> Result<(), Error> {
    let fcntl = ScmpSyscall::from_name("fcntl")?;
    let command =
        |cmd: i32| ScmpArgCompare::new(1, ScmpCompareOp::Equal, u64::from(cmd.cast_unsigned()));
    for &op in FILE_COMMANDS {
        filter.add_rule_conditional(ScmpAction::Allow, fcntl, &[command(op)])?;
    }
    let asynchronous = u64::from(libc::O_ASYNC.cast_unsigned());
    let synchronous = ScmpArgCompare::new(2, ScmpCompareOp::MaskedEqual(asynchronous), 0);
    filter.add_rule_conditional(
        ScmpAction::Allow,
        fcntl,
        &[command(libc::F_SETFL), synchronous],
    )?;
    Ok(())
}

pub(super) fn syscalls() -> Result<(), Error> {
    let mut filter = ScmpFilterContext::new(ScmpAction::Errno(libc::EPERM))?;
    descriptor_rules(&mut filter)?;
    for name in ALLOWED {
        filter.add_rule(ScmpAction::Allow, ScmpSyscall::from_name(name)?)?;
    }
    #[cfg(target_arch = "x86_64")]
    for name in [
        "arch_prctl",
        "poll",
        "access",
        "readlink",
        "stat",
        "lstat",
        "open",
        "rename",
        "mkdir",
        "unlink",
        "time",
    ] {
        filter.add_rule(ScmpAction::Allow, ScmpSyscall::from_name(name)?)?;
    }
    // clone3 takes a pointer to a structure that a filter cannot inspect.
    // ENOSYS makes libc fall back to the inspectable thread syscall.
    filter.add_rule(
        ScmpAction::Errno(libc::ENOSYS),
        ScmpSyscall::from_name("clone3")?,
    )?;
    let flags = libc::CLONE_VM
        | libc::CLONE_FS
        | libc::CLONE_FILES
        | libc::CLONE_SIGHAND
        | libc::CLONE_THREAD
        | libc::CLONE_SYSVSEM
        | libc::CLONE_SETTLS
        | libc::CLONE_PARENT_SETTID
        | libc::CLONE_CHILD_CLEARTID;
    let equal = |index, value| ScmpArgCompare::new(index, ScmpCompareOp::Equal, value);
    filter.add_rule_conditional(
        ScmpAction::Allow,
        ScmpSyscall::from_name("clone")?,
        &[equal(0, u64::from(flags.cast_unsigned()))],
    )?;
    filter.add_rule_conditional(
        ScmpAction::Allow,
        ScmpSyscall::from_name("prlimit64")?,
        &[equal(0, 0), equal(2, 0)],
    )?;
    filter.load()?;
    Ok(())
}
