//! One ordered history writer per session. Stopping a poller discards its
//! backlog, but cannot cancel an owner commit whose outcome is still unknown.

mod delivery;

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use tokio::{
    sync::{Mutex, OwnedMutexGuard, mpsc, oneshot, watch},
    task::JoinSet,
};
use uuid::Uuid;

use super::{Session, Sessions, Tasks};
use crate::printers::{
    history::{Observed, Poll},
    store::Connection,
};
use delivery::Delivery;

#[derive(Clone, Default)]
pub(super) struct Workers(Arc<std::sync::Mutex<Registry>>);

#[derive(Default)]
struct Registry {
    writers: JoinSet<()>,
    fences: HashMap<Uuid, Weak<Mutex<()>>>,
    deliveries: HashMap<tokio::task::Id, Weak<Delivery>>,
}

struct Writer {
    delivery: Arc<Delivery>,
    completed: watch::Sender<u64>,
    fence: Arc<Mutex<()>>,
    task: tokio::task::Id,
    tasks: Tasks,
    printer: Connection,
}

pub(super) struct Queue {
    sender: mpsc::Sender<Poll>,
    delivery: Arc<Delivery>,
    tasks: Tasks,
    // Wake even a writer waiting behind an earlier session of the same printer.
    _stop: oneshot::Sender<()>,
}

impl Queue {
    /// Refuse the newest whole poll on overflow. Never wait, reorder the
    /// accepted polls or manufacture an outage to stand in for a lost poll.
    pub(super) fn offer(&self, id: Uuid, poll: Poll) {
        // Order this timestamp with replacement even if the task was
        // stopped during normalization, before the queue could accept it.
        {
            let tasks = self.tasks.lock().expect("printer sessions");
            if !Session::is_current(&tasks, id) {
                return;
            }
            self.delivery.owner.note_offer(poll.at);
        }
        if let Err(error) = self.delivery.offer(&self.sender, poll) {
            tracing::warn!(printer = %id, %error, "printer history poll dropped");
        }
    }
}

impl Registry {
    // Retain only live workers across repeated disconnects, including
    // workers that exited with a cancellation or panic.
    fn reap(&mut self) {
        self.deliveries.retain(|_, live| live.strong_count() > 0);
        while let Some(result) = self.writers.try_join_next() {
            if let Err(error) = result {
                tracing::warn!(%error, "printer history worker failed");
            }
        }
    }

    // A stop/restart or two concurrent edits must all use the same fence,
    // even when there is temporarily no registered task for this printer.
    fn fence(&mut self, id: Uuid) -> Arc<Mutex<()>> {
        if let Some(fence) = self.fences.get(&id).and_then(Weak::upgrade) {
            return fence;
        }
        self.fences.retain(|_, fence| fence.strong_count() > 0);
        let fence = Arc::new(Mutex::new(()));
        self.fences.insert(id, Arc::downgrade(&fence));
        fence
    }
}

impl Workers {
    pub(super) fn start(&self, session: &Session, owner: Arc<Observed>) -> Queue {
        let mut registry = self.0.lock().expect("history workers");
        registry.reap();
        let task = tokio::task::id();
        let (completed, progress) = watch::channel(0);
        let delivery = Delivery::new(owner, session.pool.clone(), progress);
        registry.deliveries.insert(task, Arc::downgrade(&delivery));
        let writer = Writer {
            delivery: delivery.clone(),
            completed,
            fence: registry.fence(session.id),
            task,
            tasks: session.tasks.clone(),
            printer: session.printer.clone(),
        };
        // Eight pending polls plus the one currently being committed.
        let (sender, pending) = mpsc::channel(8);
        let (stop, stopped) = oneshot::channel();
        registry.writers.spawn(writer.run(pending, stopped));
        Queue {
            sender,
            delivery,
            tasks: session.tasks.clone(),
            _stop: stop,
        }
    }
}

impl Writer {
    async fn run(self, mut pending: mpsc::Receiver<Poll>, mut stopped: oneshot::Receiver<()>) {
        while let Some(poll) = pending.recv().await {
            let _guard = tokio::select! {
                biased;
                _ = &mut stopped => return,
                guard = self.fence.lock() => guard,
            };
            // Check the polling task, not the writer. The binding store
            // also checks the exact saved revision before returning scopes.
            if !Session::registered(
                &self.tasks.lock().expect("printer sessions"),
                self.printer.id,
                self.task,
            ) {
                return;
            }
            self.delivery.submit(&self.printer, poll).await;
            self.completed.send_modify(|count| *count += 1);
        }
    }
}

impl Sessions {
    /// Always acquire before the fleet gate, Host grant or Machines writer.
    /// Controls and operational recording never wait for this fence.
    pub(in crate::printers) async fn history_fence(&self, id: Uuid) -> OwnedMutexGuard<()> {
        let fence = self.workers.0.lock().expect("history workers").fence(id);
        fence.lock_owned().await
    }

    #[cfg(test)]
    pub(in crate::printers) async fn join_history_workers(&self) {
        let mut writers = std::mem::take(&mut self.workers.0.lock().unwrap().writers);
        while let Some(result) = writers.join_next().await {
            result.unwrap();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn wait_for_exit(task: tokio::task::AbortHandle) {
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn reaping_cancelled_and_finished_writers_keeps_an_admitted_commit_alive() {
        let mut registry = Registry::default();
        let (commit, pending) = oneshot::channel();
        registry
            .writers
            .spawn(async move { pending.await.unwrap() });
        let stopped = registry.writers.spawn(std::future::pending());
        stopped.abort();
        let finished = registry.writers.spawn(async {});
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            wait_for_exit(stopped).await;
            wait_for_exit(finished).await;
        })
        .await
        .unwrap();
        registry.reap();
        assert_eq!(registry.writers.len(), 1);
        commit.send(()).unwrap();
        registry.writers.join_next().await.unwrap().unwrap();
        assert!(registry.writers.is_empty());
    }
}
