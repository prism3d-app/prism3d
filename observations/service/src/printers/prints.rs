//! Trusted release only. Never wait for Machines while holding the sampler:
//! delivery itself may be waiting to enter this very recorder.

use std::sync::Arc;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    machines::{JobId, dispatch_v1::MachineBinding, print_records_v1::RecordedPrint},
    observations::{
        measurements_v1::{BindingScope, WriteError},
        printer_v1::{PollDelivery, PollReceipt, PollSession},
    },
};
use uuid::Uuid;

use super::PrinterHistory;
use crate::{
    archive::{ArchiveError, Attempt, Outcome, Session},
    capture::{ArchivePolicy, Provisional, Sealed},
};

/// Release-resolved policy and current dedicated channels for one Machines attempt.
pub struct PrintStart<'a> {
    pub archive: Uuid,
    pub job: JobId,
    pub target: MachineBinding,
    pub start: DateTime<Utc>,
    pub scopes: &'a [BindingScope],
    pub policy: ArchivePolicy,
}

/// A frozen prefix bound to one polling task, not a qualification or a grant.
pub struct LivePrint {
    provisional: Provisional,
    target: MachineBinding,
    session: PollSession,
    from: DateTime<Utc>,
}

fn uncertain(error: WriteError) -> ArchiveError {
    tracing::warn!(%error, "could not verify live print delivery");
    ArchiveError::Conflict
}

impl PrinterHistory {
    async fn settled(
        self: &Arc<Self>,
        polls: &dyn PollDelivery,
        target: MachineBinding,
        from: DateTime<Utc>,
    ) -> Result<PollReceipt, ArchiveError> {
        polls
            .settle(target, self.clone(), from)
            .await
            .map_err(uncertain)
    }

    /// Freeze the selected prefix on the poll recorder, before warm-up.
    /// Supply the owning Machines sessions and verified live bindings.
    ///
    /// # Errors
    /// Refuse invalid policy, mismatched bindings or uncertain delivery.
    pub async fn provision_print(
        self: &Arc<Self>,
        polls: &dyn PollDelivery,
        request: PrintStart<'_>,
    ) -> Result<LivePrint, ArchiveError> {
        let PrintStart {
            archive,
            job,
            target,
            start,
            scopes,
            policy,
        } = request;
        if scopes.iter().any(|scope| {
            scope.until.is_some() || Uuid::from(scope.revision) != Uuid::from(target.revision)
        }) {
            return Err(ArchiveError::Conflict);
        }
        let from = start
            .checked_sub_signed(policy.pre_event.unwrap_or_default())
            .ok_or(ArchiveError::Invalid)?;
        let receipt = self.settled(polls, target, from).await?;
        let provisional = {
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(uncertain)?;
            active.recorder.provision(
                archive,
                Attempt::Print { job, target },
                start,
                scopes,
                policy,
            )?
        };
        if self.settled(polls, target, from).await? != receipt {
            return Err(ArchiveError::Conflict);
        }
        Ok(LivePrint {
            provisional,
            target,
            session: receipt.session,
            from,
        })
    }

    /// Select a terminal half-open interval after Machines commits its decision.
    /// Supply `None` for an unqualified attempt. No Storage work happens here.
    ///
    /// # Errors
    /// Refuse a different task, incomplete delivery or a conflicting selection.
    /// Retry a concurrent poll with the same handle, never a replacement sampler.
    pub async fn seal_print(
        self: &Arc<Self>,
        polls: &dyn PollDelivery,
        live: &LivePrint,
        confirmed: Option<RecordedPrint>,
        outcome: Outcome,
        end: DateTime<Utc>,
    ) -> Result<Option<Sealed>, ArchiveError> {
        let receipt = self.settled(polls, live.target, live.from).await?;
        if receipt.session != live.session {
            return Err(ArchiveError::Conflict);
        }
        let (revision, read) = {
            let mut active = self.capture.lock().await;
            active.recover().await.map_err(uncertain)?;
            let read = active.recorder.archive_read(
                &live.provisional,
                confirmed.map(Session::print),
                outcome,
                end,
            )?;
            (active.recorder.archive_revision(), read)
        };
        let Some(read) = read else { return Ok(None) };
        let sealed = read.seal().await?;
        if self.settled(polls, live.target, live.from).await? != receipt {
            return Err(ArchiveError::Conflict);
        }
        let mut active = self.capture.lock().await;
        active.recover().await.map_err(uncertain)?;
        if active.recorder.archive_revision() != revision {
            return Err(ArchiveError::Conflict);
        }
        Ok(sealed)
    }
}
