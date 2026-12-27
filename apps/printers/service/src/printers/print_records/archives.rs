//! Machines' side of print capture. Only Observations can associate an archive
//! ID with a session. No dispatch, file or graph grant participates here.

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity, IdentityError},
    machines::{
        JobId, MachineId,
        dispatch_v1::MachineBinding,
        print_records_v1::{RecordedPrint, RecordingThreshold},
    },
    observations::{
        archives_v1::{ArchiveAccess, ArchiveId, RecordedSession, Request, Scope},
        measurements_v1::{BindingScope, ResourceOwner, TimeRange},
        printer_v1::Reply,
    },
};
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use super::{Opening, print_facts};
use crate::{
    database::{Pool, Transaction, query_tx},
    printers::history::bindings,
};

/// A committed opening and one unambiguous channel, not a qualification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PrintAttempt {
    pub job: JobId,
    pub target: MachineBinding,
    pub threshold: RecordingThreshold,
    pub started_at: DateTime<Utc>,
    pub binding: BindingScope,
}

/// The end observed by Machines, independent of archive eligibility.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrintOutcome {
    Succeeded,
    Failed,
    Interrupted,
}

/// A closed attempt. Only a committed recording may be attached to an archive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminalPrint {
    pub attempt: PrintAttempt,
    pub ended_at: DateTime<Utc>,
    pub outcome: PrintOutcome,
    pub record: Option<RecordedPrint>,
}

/// Read-only owner adapter for trusted release composition.
pub struct PrintArchives {
    pool: Pool,
}

impl PrintArchives {
    /// Bind the Machines journal, not an Observations or Storage database.
    #[must_use]
    pub fn new(pool: Pool) -> Self {
        Self { pool }
    }

    /// Resolve the one open attempt on this printer. Missing or ambiguous
    /// evidence, including a channel first seen after opening, yields `None`.
    ///
    /// # Errors
    /// Refuses unavailable or undecodable owner state.
    pub async fn active(
        &self,
        machine: MachineId,
        key: &str,
    ) -> sqlx::Result<Option<PrintAttempt>> {
        let filter = Expr::col("printer_id")
            .eq(Uuid::from(machine))
            .and(Expr::col("ended_at").is_null());
        Ok(match self.lookup(filter, key).await? {
            Some(Facts::Active(attempt)) => Some(attempt),
            Some(Facts::Closed(_)) | None => None,
        })
    }

    /// Confirm a provisional capture without following a reused channel key.
    ///
    /// # Errors
    /// Refuses unavailable or undecodable owner state.
    pub async fn confirm(
        &self,
        attempt: PrintAttempt,
        key: &str,
    ) -> sqlx::Result<Option<TerminalPrint>> {
        Ok(self
            .terminal(attempt.job, key)
            .await?
            .filter(|closed| closed.attempt == attempt))
    }

    /// Reopen a closed job by its durable ID, even after another job starts.
    ///
    /// # Errors
    /// Refuses unavailable or undecodable owner state.
    pub async fn terminal(&self, job: JobId, key: &str) -> sqlx::Result<Option<TerminalPrint>> {
        let filter = Expr::col("id")
            .eq(Uuid::from(job))
            .and(Expr::col("ended_at").is_not_null());
        Ok(match self.lookup(filter, key).await? {
            Some(Facts::Closed(terminal)) => Some(terminal),
            Some(Facts::Active(_)) | None => None,
        })
    }

    /// Bind the ID recovered by the release from Observations' selection for
    /// this record. The v1 reader independently checks that immutable link.
    #[must_use]
    pub fn access<'a>(
        &'a self,
        identity: &'a dyn Identity,
        archive: ArchiveId,
        terminal: TerminalPrint,
        key: &'a str,
    ) -> impl ArchiveAccess + 'a {
        Access {
            owner: self,
            identity,
            archive,
            terminal,
            key,
        }
    }

    async fn lookup(&self, filter: Expr, key: &str) -> sqlx::Result<Option<Facts>> {
        let mut tx = self.pool.read().await?;
        let statement = print_facts()
            .columns(["started_at", "ended_at"])
            .and_where(filter)
            .and_where(Expr::col("printer_id").equals("observed_printer_id"))
            .and_where(Expr::col("observed_binding").is_not_null())
            .and_where(Expr::col("recording_threshold").is_not_null())
            .take();
        // Both job ID and open job per printer have owner uniqueness constraints.
        let row: Option<Job> = query_tx!(&mut tx, statement, query_as_with, fetch_optional)?;
        let facts = match row {
            Some(job) => job.resolve(&mut tx, key).await?,
            None => None,
        };
        tx.commit().await?;
        Ok(facts)
    }
}

#[derive(sqlx::FromRow)]
struct Job {
    #[sqlx(flatten)]
    opening: Opening,
    started_at: DateTime<Utc>,
    ended_at: Option<DateTime<Utc>>,
    recorded_at: Option<DateTime<Utc>>,
    print_position: Option<i64>,
}

enum Facts {
    Active(PrintAttempt),
    Closed(TerminalPrint),
}

impl Job {
    async fn resolve(self, tx: &mut Transaction<'_>, key: &str) -> sqlx::Result<Option<Facts>> {
        let opening = &self.opening;
        let binding = bindings::resolve(
            &mut *tx,
            opening.observed_printer_id,
            opening.observed_binding,
            key,
        )
        .await?;
        let Some(binding) = binding.filter(|scope| scope.contains(self.started_at)) else {
            return Ok(None);
        };
        let attempt = PrintAttempt {
            job: opening.id.into(),
            target: opening.target(),
            threshold: opening.threshold()?,
            started_at: self.started_at,
            binding,
        };
        self.events(tx, attempt).await
    }

    async fn events(
        &self,
        tx: &mut Transaction<'_>,
        attempt: PrintAttempt,
    ) -> sqlx::Result<Option<Facts>> {
        let events = Query::select()
            .columns(["kind", "occurred_at"])
            .from("job_events")
            .and_where(Expr::col("job_id").eq(self.opening.id))
            .and_where(Expr::col("kind").is_in(["started", "finished", "failed", "stopped"]))
            .limit(3)
            .take();
        // There must be one opening and at most one reported end. Never
        // resolve contradictory reports by sorting or picking a winner.
        let mut rows: Vec<(String, DateTime<Utc>)> =
            query_tx!(tx, events, query_as_with, fetch_all)?;
        let Some(start) = rows
            .iter()
            .position(|(kind, at)| kind == "started" && *at == self.started_at)
        else {
            return Ok(None);
        };
        rows.swap_remove(start);
        let Some(ended_at) = self.ended_at else {
            return Ok(rows.is_empty().then_some(Facts::Active(attempt)));
        };
        let outcome = match rows.as_slice() {
            // A disappeared or replaced job closes without a terminal report.
            [] => PrintOutcome::Interrupted,
            [(kind, at)] if *at == ended_at => match kind.as_str() {
                "finished" => PrintOutcome::Succeeded,
                "failed" => PrintOutcome::Failed,
                "stopped" => PrintOutcome::Interrupted,
                _ => return Ok(None),
            },
            _ => return Ok(None),
        };
        Ok(self
            .terminal(attempt, ended_at, outcome)?
            .map(Facts::Closed))
    }

    fn terminal(
        &self,
        attempt: PrintAttempt,
        ended_at: DateTime<Utc>,
        outcome: PrintOutcome,
    ) -> sqlx::Result<Option<TerminalPrint>> {
        let Some(range) = TimeRange::new(attempt.started_at, ended_at) else {
            return Ok(None);
        };
        if !attempt.binding.covers(range) {
            return Ok(None);
        }
        let record = match (self.print_position, self.recorded_at) {
            (None, None) => None,
            (Some(1..), Some(at)) if at >= range.start() => Some(self.opening.record(at)?),
            _ => return Ok(None),
        };
        // A late matching native report may establish flow after close.
        // Acceptance and completion qualify in the opening/closing commit.
        let consistent = match attempt.threshold {
            RecordingThreshold::Acceptance => self.recorded_at == Some(range.start()),
            RecordingThreshold::FirstFlow => true,
            RecordingThreshold::Completion => {
                self.recorded_at == (outcome == PrintOutcome::Succeeded).then_some(ended_at)
            }
        };
        Ok(consistent.then_some(TerminalPrint {
            attempt,
            ended_at,
            outcome,
            record,
        }))
    }
}

struct Access<'a> {
    owner: &'a PrintArchives,
    identity: &'a dyn Identity,
    archive: ArchiveId,
    terminal: TerminalPrint,
    key: &'a str,
}

impl ArchiveAccess for Access<'_> {
    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        request: Request,
    ) -> Reply<'a, Scope, IdentityError> {
        Box::pin(async move {
            self.identity
                .authorize(caller, Action::ViewWorkshop)
                .await?;
            let current = self
                .owner
                .terminal(self.terminal.attempt.job, self.key)
                .await
                .map_err(|error| {
                    tracing::warn!(%error, "cannot verify Machines print archive");
                    IdentityError::Unavailable
                })?;
            if current != Some(self.terminal) {
                return Err(IdentityError::Forbidden);
            }
            let record = self.terminal.record.ok_or(IdentityError::Forbidden)?;
            let attempt = self.terminal.attempt;
            let scope = Scope {
                archive: self.archive,
                session: RecordedSession::Print(record),
                binding: BindingScope {
                    from: attempt.started_at,
                    until: Some(self.terminal.ended_at),
                    ..attempt.binding
                },
            };
            scope.check(ResourceOwner::Machines, request)?;
            Ok(scope)
        })
    }
}
