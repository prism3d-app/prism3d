//! Cancellation must not release an input when SIGKILL has merely been sent.
//! Keep the descriptor through the child's actual exit, including on shutdown.

use nix::{
    errno::Errno,
    sys::wait::{Id, WaitPidFlag, waitid},
    unistd::Pid,
};
use tokio::process::Child;

pub(super) struct Running<I: Send + 'static> {
    pub child: Child,
    input: Option<I>,
}

impl<I: Send + 'static> Running<I> {
    pub fn new(child: Child, input: I) -> Self {
        Self {
            child,
            input: Some(input),
        }
    }
}

impl<I: Send + 'static> Drop for Running<I> {
    fn drop(&mut self) {
        let Some(pid) = self.child.id().and_then(|pid| i32::try_from(pid).ok()) else {
            return;
        };
        let _kill = self.child.start_kill();
        // Keep the input even if runtime shutdown discards the queued work:
        // the same Drop then runs synchronously as a last resort.
        let hold = UntilExit {
            pid: Pid::from_raw(pid),
            _input: self.input.take(),
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            drop(runtime.spawn_blocking(move || drop(hold)));
        }
    }
}

struct UntilExit<I> {
    pid: Pid,
    _input: I,
}

impl<I> Drop for UntilExit<I> {
    fn drop(&mut self) {
        // Tokio retains responsibility for reaping. ECHILD means the
        // runtime has already collected it by the time we start waiting.
        loop {
            match waitid(
                Id::Pid(self.pid),
                WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT,
            ) {
                Err(Errno::EINTR) => (),
                Ok(_) | Err(Errno::ECHILD) => break,
                Err(error) => {
                    tracing::error!(%error,"could not observe slicer exit");
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nix::sys::wait::WaitStatus;
    use tokio::sync::oneshot;

    struct Observed(Pid, Option<oneshot::Sender<bool>>);

    impl Drop for Observed {
        fn drop(&mut self) {
            let status = waitid(
                Id::Pid(self.0),
                WaitPidFlag::WEXITED | WaitPidFlag::WNOWAIT | WaitPidFlag::WNOHANG,
            );
            let exited = matches!(
                status,
                Ok(WaitStatus::Signaled(..) | WaitStatus::Exited(..)) | Err(Errno::ECHILD)
            );
            let _sent = self.1.take().unwrap().send(exited);
        }
    }

    #[tokio::test]
    async fn dropping_a_running_invocation_keeps_the_input_until_the_child_exits() {
        let (running, receipt) = start();
        drop(running);
        assert!(receipt.await.unwrap());
    }

    fn start() -> (Running<Observed>, oneshot::Receiver<bool>) {
        let child = tokio::process::Command::new("/bin/sleep")
            .arg("60")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = Pid::from_raw(i32::try_from(child.id().unwrap()).unwrap());
        let (released, receipt) = oneshot::channel();
        let running = Running::new(child, Observed(pid, Some(released)));
        (running, receipt)
    }

    #[test]
    fn shutdown_after_runtime_exit_still_waits_for_the_child() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (running, receipt) = runtime.block_on(async { start() });
        drop(runtime);
        drop(running);
        assert!(receipt.blocking_recv().unwrap());
    }

    #[tokio::test]
    async fn a_collected_child_needs_no_second_kill_or_wait() {
        let (mut running, receipt) = start();
        running.child.kill().await.unwrap();
        drop(running);
        assert!(receipt.await.unwrap());
    }
}
