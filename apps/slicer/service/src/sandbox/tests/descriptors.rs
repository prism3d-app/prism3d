use std::fs::File;

use nix::{
    errno::Errno,
    fcntl::{FcntlArg, OFlag, fcntl},
    libc,
    unistd::isatty,
};

use super::{child, policy};

// The safe fcntl binding intentionally has no variants to set a signal
// recipient. Pin the Linux command numbers against the policy *and* exercise
// the generated filter on a real descriptor in the disposable process.
#[test]
fn file_descriptors_cannot_request_asynchronous_signals() {
    // asm-generic/fcntl.h, common to the two supported 64-bit ABIs.
    const F_SETOWN_EX: i32 = 15;
    const F_SETSIG: i32 = 10;
    for command in [
        libc::F_SETOWN,
        F_SETOWN_EX,
        F_SETSIG,
        libc::F_NOTIFY,
        libc::F_SETLEASE,
    ] {
        assert!(!policy::FILE_COMMANDS.contains(&command));
    }
    assert!(child("descriptors").success());
}

pub(super) fn check_kernel() {
    let file = File::create("work/ordinary").unwrap();
    let flags = OFlag::from_bits_retain(fcntl(&file, FcntlArg::F_GETFL).unwrap());
    assert_eq!(
        fcntl(&file, FcntlArg::F_SETFL(flags | OFlag::O_NONBLOCK)),
        Ok(0)
    );
    assert_eq!(
        fcntl(&file, FcntlArg::F_SETFL(flags | OFlag::O_ASYNC)),
        Err(Errno::EPERM)
    );
    assert_eq!(fcntl(&file, FcntlArg::F_GETPIPE_SZ), Err(Errno::EPERM));
    // isatty uses ioctl. It must be denied, not merely return ENOTTY:
    // no ioctl commands, including FIOSETOWN, SIOCSPGRP or FIOASYNC.
    assert_eq!(isatty(&file), Err(Errno::EPERM));
    file.try_clone().unwrap().set_len(4).unwrap();
    assert_eq!(file.metadata().unwrap().len(), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn launch_runs_on_the_runtime_not_the_callers_retiring_thread() {
    // An entrant on an unrelated thread can drive a future with Handle::block_on.
    // The kernel's parent relationship must be with the stable worker instead.
    let runtime = tokio::runtime::Handle::current();
    let tid = tokio::spawn(async { nix::unistd::gettid() }).await.unwrap();
    let sandbox = super::test_sandbox("/usr/bin/yes");
    let dir = sandbox.directory().await.unwrap();
    let mut child = std::thread::spawn(move || {
        runtime
            .block_on(sandbox.spawn(
                std::path::Path::new("input"),
                &[],
                &dir,
                false,
                super::limits(),
            ))
            .unwrap()
    })
    .join()
    .unwrap();
    let children = std::fs::read_to_string(format!("/proc/self/task/{tid}/children")).unwrap();
    let pids: Vec<u32> = children
        .split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    assert!(pids.contains(&child.child.id().unwrap()));
    child.child.kill().await.unwrap();
}
