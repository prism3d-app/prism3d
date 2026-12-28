//! Policy edits order against enqueue on the policy row, and against
//! dispatch on the pending row. No Machines lock crosses a Host call.

use sea_query::{Expr, ExprTrait, JoinType, LockType, Order, Query, SelectStatement};
use uuid::Uuid;

use super::{Policy, render};
use crate::database::{Pool, Transaction, expressions::lock, query_pool, query_tx};
use crate::printers::errors::{Level, Shown};

const POLICY: &str = "job_alert_policy";
const OUTBOX: &str = "job_alert_outbox";

fn policy() -> SelectStatement {
    Query::select()
        .columns([
            "revision",
            "destinations",
            "started",
            "failed",
            "finished",
            "progress",
            "photos",
            "plate_check_enabled",
        ])
        .from(POLICY)
        .take()
}

pub(super) async fn read(pool: &Pool) -> sqlx::Result<Policy> {
    query_pool!(pool, policy(), query_as_with, fetch_one)
}

pub(super) async fn locked_policy(tx: &mut Transaction<'_>) -> sqlx::Result<Policy> {
    let mut statement = policy();
    lock(&mut statement, tx.engine(), LockType::Share);
    query_tx!(tx, statement, query_as_with, fetch_one)
}

pub(super) async fn save(
    tx: &mut Transaction<'_>,
    mut input: Policy,
) -> sqlx::Result<Option<Policy>> {
    let revision = Uuid::new_v4();
    let update = Query::update()
        .table(POLICY)
        .value("revision", revision)
        .value("destinations", crate::postgres::json(&input.destinations)?)
        .value("started", input.started.as_deref())
        .value("failed", input.failed.as_deref())
        .value("finished", input.finished.as_deref())
        .value("progress", crate::postgres::json(&input.progress)?)
        .value("photos", crate::postgres::json(&input.photos)?)
        .value("plate_check_enabled", input.plate_check_enabled)
        .and_where(Expr::col("revision").eq(input.revision))
        .take();
    if query_tx!(&mut *tx, update, query_with, execute)?.rows_affected() == 0 {
        return Ok(None);
    }
    // New settings apply only to future events. Withdraw outstanding
    // permission; already dispatched rows still need reconciliation.
    let cancel = Query::delete()
        .from_table(OUTBOX)
        .and_where(Expr::col("claimed").eq(false))
        .take();
    query_tx!(tx, cancel, query_with, execute)?;
    input.revision = revision;
    Ok(Some(input))
}

#[derive(Clone, Copy)]
pub(in crate::printers) enum Event<'a> {
    Started,
    Failed,
    Finished,
    Milestone(u8),
    NearEnd(u8),
    BambuError(&'a Shown),
}

impl Event<'_> {
    fn template(self, saved: &Policy, bambu: bool) -> Option<String> {
        match self {
            Self::Started => saved.started.clone(),
            Self::Failed => saved.failed.clone(),
            Self::Finished => saved.finished.clone(),
            Self::Milestone(p) => Some(format!("{{printer}} reached {p}%.")),
            Self::NearEnd(p) => Some(format!("{{printer}} is approaching completion ({p}%).")),
            Self::BambuError(e)
                if bambu
                    && saved.progress.bambu_error_enabled
                    && e.code.is_some()
                    && e.level != Level::Info =>
            {
                Some(format!("{{printer}}: {}", e.title))
            }
            Self::BambuError(_) => None,
        }
    }
}

pub(in crate::printers) async fn enqueue(
    tx: &mut Transaction<'_>,
    id: Uuid,
    job: Uuid,
    event: Event<'_>,
) -> sqlx::Result<()> {
    let saved = locked_policy(tx).await?;
    if !saved.valid() {
        return Ok(());
    }
    queue(tx, &saved, id, job, event).await
}

pub(super) async fn queue(
    tx: &mut Transaction<'_>,
    saved: &Policy,
    id: Uuid,
    job: Uuid,
    event: Event<'_>,
) -> sqlx::Result<()> {
    if saved.destinations.is_empty() {
        return Ok(());
    }
    let context = Query::select()
        .columns([
            ("j", "printer_name"),
            ("p", "protocol"),
            ("p", "still_revision"),
        ])
        .from_as("jobs", "j")
        .join_as(
            JoinType::LeftJoin,
            "printers",
            "p",
            Expr::col(("p", "id"))
                .equals(("j", "printer_id"))
                .and(Expr::col(("p", "connection_revision")).equals(("j", "observed_binding"))),
        )
        .and_where(Expr::col(("j", "id")).eq(job))
        .take();
    let (printer, protocol, still): (Option<String>, Option<String>, Option<Uuid>) =
        query_tx!(&mut *tx, context, query_as_with, fetch_one)?;
    let Some(pattern) = event.template(saved, protocol.as_deref() == Some("bambu")) else {
        return Ok(());
    };
    let message = render(&pattern, printer.as_deref().unwrap_or_default());
    Queued {
        id,
        job: Some(job),
        message: &message,
        terminal: !matches!(event, Event::Started),
        still: still.filter(|_| !matches!(event, Event::Failed)),
        finish: matches!(event, Event::Finished),
    }
    .insert(tx, saved)
    .await
}

pub(super) struct Queued<'a> {
    pub id: Uuid,
    pub job: Option<Uuid>,
    pub message: &'a str,
    pub terminal: bool,
    pub still: Option<Uuid>,
    pub finish: bool,
}

impl Queued<'_> {
    pub(super) async fn insert(self, tx: &mut Transaction<'_>, saved: &Policy) -> sqlx::Result<()> {
        let mut insert = Query::insert();
        insert.into_table(OUTBOX).columns([
            "event_id",
            "job_id",
            "destination_id",
            "revision",
            "message",
            "queued_at",
            "terminal",
            "still_revision",
            "finish_photo",
        ]);
        for target in &saved.destinations {
            let still_revision = self.still.filter(|_| saved.photos.contains(target));
            insert
                .values([
                    Expr::val(self.id),
                    Expr::val(self.job),
                    Expr::val(target.id),
                    Expr::val(target.revision),
                    Expr::val(self.message),
                    tx.now(),
                    Expr::val(self.terminal),
                    Expr::val(still_revision),
                    Expr::val(self.finish && still_revision.is_some()),
                ])
                .expect("one value per alert column");
        }
        query_tx!(tx, insert, query_with, execute).map(drop)
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Pending {
    pub event_id: Uuid,
    // Jobless rows are plate-check advisories. Their job/binding evidence,
    // if any, is live-only and is never used to open a camera on dispatch.
    pub job_id: Option<Uuid>,
    pub destination_id: Uuid,
    pub revision: Uuid,
    pub message: String,
    pub claimed: bool,
    pub still_revision: Option<Uuid>,
    pub finish_photo: bool,
    pub queued_at: sqlx::types::chrono::DateTime<sqlx::types::chrono::Utc>,
}

/// Fan out one transition together. Break timestamp ties in favor of starts.
#[cfg(test)]
pub(super) async fn next(pool: &Pool) -> sqlx::Result<Vec<Pending>> {
    next_batch(pool, None).await
}

#[derive(Clone, Copy)]
pub(super) enum Lane {
    JobText,
    JobPhoto,
    Plate,
}

pub(super) async fn next_batch(pool: &Pool, lane: Option<Lane>) -> sqlx::Result<Vec<Pending>> {
    let mut first = Query::select()
        .column("event_id")
        .from(OUTBOX)
        .order_by("queued_at", Order::Asc)
        .order_by("terminal", Order::Asc)
        .order_by("event_id", Order::Asc)
        .limit(1)
        .take();
    let mut rows = Query::select()
        .columns([
            "event_id",
            "job_id",
            "destination_id",
            "revision",
            "message",
            "claimed",
            "still_revision",
            "finish_photo",
            "queued_at",
        ])
        .from(OUTBOX)
        .take();
    if let Some(lane) = lane {
        let job = Expr::col("job_id").is_not_null();
        let photo = Expr::col("still_revision").is_not_null();
        let condition = match lane {
            Lane::JobText => job.and(photo.not()),
            Lane::JobPhoto => job.and(photo),
            Lane::Plate => job.not(),
        };
        first.and_where(condition.clone());
        rows.and_where(condition);
    }
    rows.and_where(Expr::col("event_id").in_subquery(first));
    query_pool!(pool, rows, query_as_with, fetch_all)
}

/// The same observed job and still source must remain assigned to the same machine.
pub(super) async fn photo_printer(
    pool: &Pool,
    pending: &Pending,
    revision: Uuid,
) -> sqlx::Result<Option<Uuid>> {
    let ended = Expr::col(("j", "ended_at")).is_not_null();
    let stmt = Query::select()
        .column(("p", "id"))
        .from_as("jobs", "j")
        .join_as(
            JoinType::InnerJoin,
            "printers",
            "p",
            Expr::col(("p", "id"))
                .equals(("j", "printer_id"))
                .and(Expr::col(("p", "connection_revision")).equals(("j", "observed_binding"))),
        )
        .and_where(Expr::col(("j", "id")).eq(pending.job_id))
        .and_where(Expr::col(("j", "printer_job_id")).is_not_null())
        .and_where(Expr::col(("p", "address")).is_not_null())
        .and_where(Expr::col(("p", "still_revision")).eq(revision))
        .and_where(if pending.finish_photo {
            ended
        } else {
            ended.not()
        })
        .take();
    query_pool!(pool, stmt, query_scalar_with, fetch_optional)
}

impl Pending {
    fn identity(&self) -> Expr {
        Expr::col("event_id")
            .eq(self.event_id)
            .and(Expr::col("destination_id").eq(self.destination_id))
    }

    pub(super) async fn claim(&self, pool: &Pool) -> sqlx::Result<bool> {
        Ok(query_pool!(pool, self.claim_statement(), query_with, execute)?.rows_affected() == 1)
    }

    pub(super) async fn claim_in(&self, tx: &mut Transaction<'_>) -> sqlx::Result<bool> {
        Ok(query_tx!(tx, self.claim_statement(), query_with, execute)?.rows_affected() == 1)
    }

    fn claim_statement(&self) -> sea_query::UpdateStatement {
        Query::update()
            .table(OUTBOX)
            .value("claimed", true)
            .and_where(self.identity())
            .and_where(Expr::col("claimed").eq(false))
            .take()
    }

    pub(super) async fn retire(&self, pool: &Pool) -> sqlx::Result<()> {
        let remove = Query::delete()
            .from_table(OUTBOX)
            .and_where(self.identity())
            .take();
        query_pool!(pool, remove, query_with, execute).map(drop)
    }

    pub(super) async fn cancel(&self, pool: &Pool) -> sqlx::Result<()> {
        let remove = Query::delete()
            .from_table(OUTBOX)
            .and_where(self.identity())
            .and_where(Expr::col("claimed").eq(false))
            .take();
        query_pool!(pool, remove, query_with, execute).map(drop)
    }
}
