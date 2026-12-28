//! Resolve one retained terminal index entry against the original event.

use std::num::NonZeroU64;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{Machine, Outcome, Status},
    machines::automation_jobs_v1::{History, ReadError, ReplayWindow, Terminal, VERSION},
};
use sea_query::{Expr, ExprTrait, Query};
use uuid::Uuid;

use crate::database::{Pool, Transaction, query_tx};
use crate::printers::{Sessions, replay};

pub(super) struct Scope {
    machine: Machine,
    binding: Uuid,
    verified: History,
    history: History,
}

impl Scope {
    pub(super) fn new(
        machine: Machine,
        binding: Uuid,
        status: Status,
        verified: History,
    ) -> Result<Self, ReadError> {
        let source = Uuid::from(verified.source);
        if source.is_nil() || Uuid::from(verified.generation).is_nil() || binding.is_nil() {
            return Err(ReadError::DifferentHistory);
        }
        // Namespace away from Projects and bind even a position-zero
        // checkpoint to the physical connection and immutable enablement.
        let mut id = Uuid::new_v5(&source, b"machines/automation-jobs/v1");
        for part in [machine.0, binding, status.id.0, status.revision.0] {
            id = Uuid::new_v5(&id, part.as_bytes());
        }
        Ok(Self {
            machine,
            binding,
            verified,
            history: History {
                source: id.into(),
                ..verified
            },
        })
    }

    // A cancelled edit may commit without ever handing off to the new
    // observer. Do not mistake its empty stream for a verified boundary.
    pub(super) fn require_observer(&self, sessions: &Sessions) -> Result<(), ReadError> {
        sessions
            .observes_jobs(self.machine.0, self.binding)
            .then_some(())
            .ok_or(ReadError::Unavailable)
    }

    pub(super) async fn check_binding(&self, pool: &Pool) -> Result<(), ReadError> {
        if !crate::printers::store::session_is_current(pool, self.machine.0, self.binding)
            .await
            .map_err(unavailable)?
        {
            return Err(ReadError::DifferentHistory);
        }
        Ok(())
    }

    pub(super) async fn window(&self, tx: &mut Transaction<'_>) -> Result<ReplayWindow, ReadError> {
        let lineage = Query::select()
            .columns(["source", "generation"])
            .from("machines_print_stream")
            .and_where(Expr::col("singleton"))
            .take();
        let (source, generation): (Uuid, Uuid) =
            query_tx!(tx, lineage, query_as_with, fetch_one).map_err(unavailable)?;
        if source != Uuid::from(self.verified.source)
            || generation != Uuid::from(self.verified.generation)
        {
            return Err(ReadError::DifferentHistory);
        }
        let stream = Query::select()
            .columns(["floor", "tail"])
            .from("machine_job_streams")
            .and_where(Expr::col("machine").eq(self.machine.0))
            .and_where(Expr::col("binding").eq(self.binding))
            .take();
        // The first terminal event creates its own stream row atomically.
        let row: Option<(i64, i64)> =
            query_tx!(tx, stream, query_as_with, fetch_optional).map_err(unavailable)?;
        let (floor, tail) = row.unwrap_or_default();
        Ok(ReplayWindow {
            history: self.history,
            floor: floor.try_into().map_err(replay::invalid("job floor"))?,
            tail: tail.try_into().map_err(replay::invalid("job tail"))?,
        })
    }

    pub(super) async fn terminal(
        &self,
        tx: &mut Transaction<'_>,
        position: u64,
    ) -> Result<Terminal, ReadError> {
        let position = i64::try_from(position).map_err(replay::invalid("job position"))?;
        let statement = Query::select()
            .columns([
                ("c", "position"),
                ("c", "version"),
                ("c", "revision"),
                ("e", "job_id"),
                ("e", "kind"),
                ("e", "occurred_at"),
            ])
            .from_as("machine_job_changes", "c")
            .from_as("job_events", "e")
            .from_as("jobs", "j")
            .and_where(Expr::col(("c", "machine")).eq(self.machine.0))
            .and_where(Expr::col(("c", "binding")).eq(self.binding))
            .and_where(Expr::col(("c", "position")).eq(position))
            .and_where(Expr::col(("e", "id")).equals(("c", "event_id")))
            .and_where(Expr::col(("e", "job_id")).equals(("c", "job_id")))
            .and_where(Expr::col(("j", "id")).equals(("c", "job_id")))
            .and_where(Expr::col(("j", "observed_printer_id")).equals(("c", "machine")))
            .and_where(Expr::col(("j", "observed_binding")).equals(("c", "binding")))
            .take();
        let row: Option<Event> =
            query_tx!(tx, statement, query_as_with, fetch_optional).map_err(unavailable)?;
        row.ok_or(ReadError::InvalidHistory)?.decode()
    }
}

#[derive(sqlx::FromRow)]
struct Event {
    position: i64,
    version: i32,
    revision: i64,
    job_id: Uuid,
    kind: String,
    occurred_at: DateTime<Utc>,
}

impl Event {
    fn decode(self) -> Result<Terminal, ReadError> {
        let version = u16::try_from(self.version).map_err(replay::invalid("job version"))?;
        if version != VERSION {
            return Err(ReadError::UnsupportedRecordVersion(version));
        }
        let outcome = match self.kind.as_str() {
            "finished" => Outcome::Finished,
            "failed" => Outcome::Failed,
            "stopped" => Outcome::Stopped,
            _ => return Err(ReadError::InvalidHistory),
        };
        Ok(Terminal {
            position: self
                .position
                .try_into()
                .map_err(replay::invalid("job position"))?,
            job: self.job_id.into(),
            revision: NonZeroU64::new(
                self.revision
                    .try_into()
                    .map_err(replay::invalid("job revision"))?,
            )
            .ok_or(ReadError::InvalidHistory)?,
            outcome,
            at: self.occurred_at,
        })
    }
}

pub(super) fn unavailable(error: sqlx::Error) -> ReadError {
    tracing::warn!(code = ?error.as_database_error().and_then(sqlx::error::DatabaseError::code), "Machines terminal jobs unavailable");
    ReadError::Unavailable
}
