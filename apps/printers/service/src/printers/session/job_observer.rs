//! A saved connection can outlive an interrupted observer handoff.

use super::{Sessions, Uuid};

impl Sessions {
    pub(in crate::printers) fn observes_jobs(&self, machine: Uuid, revision: Uuid) -> bool {
        let tasks = self.tasks.lock().expect("printer sessions");
        tasks
            .get(&machine)
            .is_some_and(|handle| handle.revision == revision && !handle.task.is_finished())
    }
}

#[cfg(any(test, feature = "job-fixture"))]
impl Sessions {
    /// Register an inert observer for synthetic job tests. No polling,
    /// equipment commands or transfers. Drop the registry or stop to end it.
    pub fn synthetic_observer(&self, machine: Uuid, revision: Uuid) {
        use super::{Handle, mpsc, watch};

        let (commands, mut inbox) = mpsc::channel(1);
        let handle = Handle {
            revision,
            task: tokio::spawn(async move { drop(inbox.recv().await) }),
            commands,
            transfers: mpsc::channel(1).0,
            bed_changes: watch::channel(()).0,
        };
        self.end(machine);
        self.tasks
            .lock()
            .expect("printer sessions")
            .insert(machine, handle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_dead_task_is_not_an_observer_even_before_its_entry_is_reaped() {
        let sessions = Sessions::default();
        let (machine, binding) = (Uuid::from_u128(1), Uuid::from_u128(2));
        sessions.synthetic_observer(machine, binding);
        let task = sessions.tasks.lock().unwrap()[&machine].task.abort_handle();
        task.abort();
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
        assert_eq!(sessions.watched_revision(machine), Some(binding));
        assert!(!sessions.observes_jobs(machine, binding));
    }
}
