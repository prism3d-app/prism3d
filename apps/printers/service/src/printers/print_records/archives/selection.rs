//! Browser selections and the archive reader use the same opening, threshold
//! and event checks. No filename or currently watched task identifies a job.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::BindingScope;
use sea_query::{Expr, ExprTrait, Order, Query, SelectStatement};
use serde::Serialize;
use uuid::Uuid;

use super::{
    Event, Evidence, Job, PrintArchives, PrintOutcome, RecordingThreshold, attempts, lifecycle,
};
use crate::{
    database::{Transaction, query_tx},
    printers::{history::bindings::print, recording::Threshold},
};

#[derive(Clone, Copy)]
pub(in crate::printers) enum Select {
    Current,
    Recorded(Uuid),
    /// An exact open attempt, or that very job after qualification.
    Graph(Uuid),
}

#[derive(Serialize)]
pub(in crate::printers) struct Selection {
    #[serde(flatten)]
    summary: Summary,
    channels: Vec<print::Channel>,
    /// Omit without a series request; return null when no eligible key matches.
    #[serde(skip_serializing_if = "Option::is_none")]
    preferred: Option<Option<Preferred>>,
}

#[derive(Serialize)]
struct Preferred {
    id: Uuid,
    capability: print::Reading,
}

/// Owner-only evidence for a single reading. Neither the browser key nor
/// the connection revision is accepted from the caller.
#[derive(Debug, PartialEq, Eq)]
pub(in crate::printers) struct SelectedReading {
    pub key: String,
    pub scope: BindingScope,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}

impl Selection {
    /// Only channels with unique keys covering this opening reached the selection.
    pub(in crate::printers) fn prefer(&mut self, key: &str) {
        let channel = self.channels.iter().find(|sensor| sensor.key == key);
        self.preferred = Some(channel.map(|sensor| Preferred {
            id: sensor.id,
            capability: sensor.capability,
        }));
    }

    /// Pin even a provisional selection to the job the viewer chose.
    pub(in crate::printers) fn reading(
        self,
        job: Uuid,
        capability: print::Reading,
        channel: Uuid,
    ) -> Option<SelectedReading> {
        if self.summary.job_id != job {
            return None;
        }
        // A channel is unique within a connection and capability.
        let sensor = self
            .channels
            .into_iter()
            .find(|sensor| sensor.capability == capability && sensor.id == channel)?;
        Some(SelectedReading {
            key: sensor.key,
            scope: sensor.scope,
            started_at: self.summary.started_at,
            ended_at: self.summary.ended_at,
        })
    }
}

#[derive(Serialize)]
pub(in crate::printers) struct Page {
    prints: Vec<Summary>,
    next: Option<String>,
}

#[derive(Serialize)]
struct Summary {
    job_id: Uuid,
    printer_id: Uuid,
    printer_name: Option<String>,
    name: Option<String>,
    threshold: Threshold,
    recorded: bool,
    recorded_at: Option<DateTime<Utc>>,
    started_at: DateTime<Utc>,
    ended_at: Option<DateTime<Utc>>,
    outcome: Option<PrintOutcome>,
}

#[derive(sqlx::FromRow)]
struct Row {
    #[sqlx(flatten)]
    job: Job,
    printer_name: Option<String>,
    name: Option<String>,
}

// Bound both captions on every item in the fleet response.
const CAPTION_CHARS: usize = 128;

fn caption(value: &str) -> Option<String> {
    let text = value.trim();
    (!text.is_empty() && !text.chars().any(char::is_control))
        .then(|| text.chars().take(CAPTION_CHARS).collect())
}

impl Row {
    fn summary(&self, evidence: Evidence) -> Summary {
        let name = self
            .name
            .as_deref()
            .and_then(|name| name.rsplit(['/', '\\']).next())
            .and_then(caption);
        Summary {
            job_id: self.job.opening.id,
            printer_id: self.job.opening.observed_printer_id,
            printer_name: self.printer_name.as_deref().and_then(caption),
            name,
            threshold: match evidence.threshold {
                RecordingThreshold::Acceptance => Threshold::Acceptance,
                RecordingThreshold::FirstFlow => Threshold::FirstFlow,
                RecordingThreshold::Completion => Threshold::Completion,
            },
            recorded: evidence.record.is_some(),
            recorded_at: self.job.recorded_at,
            started_at: self.job.started_at,
            ended_at: self.job.ended_at,
            outcome: evidence.end.map(|(_, result)| result),
        }
    }
}

// Require a current workshop connection even for a job with no captured
// channels. A removed printer or a personal cloud snapshot is not a match.
fn selectable(tx: &Transaction<'_>) -> SelectStatement {
    let current = Query::select()
        .expr(1)
        .from("printers")
        .and_where(Expr::col("id").equals(("jobs", "observed_printer_id")))
        .and_where(Expr::col("connection_revision").equals(("jobs", "observed_binding")))
        .and_where(Expr::col("address").is_not_null())
        .take();
    attempts()
        .columns(["printer_name", "name"])
        .and_where(Expr::exists(current))
        .and_where(Expr::col("started_at").lte(tx.now()))
        .and_where(
            Expr::col("ended_at")
                .is_null()
                .or(Expr::col("ended_at").lte(tx.now())),
        )
        .and_where(
            Expr::col("recorded_at")
                .is_null()
                .or(Expr::col("recorded_at").lte(tx.now())),
        )
        .take()
}

fn qualified() -> Expr {
    Expr::col("recorded_at")
        .is_not_null()
        .and(Expr::col("print_position").gt(0))
}

impl PrintArchives {
    pub(in crate::printers) async fn select(
        &self,
        printer: Uuid,
        selection: Select,
    ) -> sqlx::Result<Option<Selection>> {
        let mut tx = self.pool.read().await?;
        let filter = match selection {
            Select::Current => Expr::col("ended_at").is_null(),
            Select::Recorded(job) => Expr::col("id").eq(job).and(qualified()),
            Select::Graph(job) => Expr::col("id")
                .eq(job)
                .and(Expr::col("ended_at").is_null().or(qualified())),
        };
        let query = selectable(&tx)
            .and_where(Expr::col("printer_id").eq(printer))
            .and_where(filter)
            .limit(2)
            .take();
        let rows: Vec<Row> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
        let [row] = rows.as_slice() else {
            return Ok(None);
        };
        let job = &row.job;
        let Some(evidence) = job.evidence(&mut tx).await? else {
            return Ok(None);
        };
        let channels = print::channels(
            &mut tx,
            printer,
            job.opening.observed_binding,
            job.started_at,
        )
        .await?;
        tx.commit().await?;
        Ok(Some(Selection {
            summary: row.summary(evidence),
            channels,
            preferred: None,
        }))
    }

    pub(in crate::printers) async fn recent(
        &self,
        limit: u8,
        before: Option<i64>,
    ) -> sqlx::Result<Page> {
        let mut tx = self.pool.read().await?;
        let mut query = selectable(&tx);
        query
            .and_where(qualified())
            .order_by("print_position", Order::Desc)
            .limit(u64::from(limit) + 1);
        if let Some(position) = before {
            query.and_where(Expr::col("print_position").lt(position));
        }
        let mut rows: Vec<Row> = query_tx!(&mut tx, query, query_as_with, fetch_all)?;
        // The cursor advances across inspected jobs, including any refused
        // for contradictory evidence. A bad row can never trap the caller.
        let more = rows.len() > usize::from(limit);
        rows.truncate(usize::from(limit));
        let next = rows
            .last()
            .filter(|_| more)
            .and_then(|row| row.job.print_position)
            .map(|position| position.to_string());
        let prints = summaries(&mut tx, rows).await?;
        tx.commit().await?;
        Ok(Page { prints, next })
    }
}

async fn summaries(tx: &mut Transaction<'_>, rows: Vec<Row>) -> sqlx::Result<Vec<Summary>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    // Fetch the whole page in one snapshot without one query per job.
    let query = lifecycle()
        .and_where(Expr::col("job_id").is_in(rows.iter().map(|row| row.job.opening.id)))
        .take();
    let events: Vec<Event> = query_tx!(tx, query, query_as_with, fetch_all)?;
    let mut by_job: HashMap<Uuid, Vec<Event>> = HashMap::new();
    for event in events {
        by_job.entry(event.job_id).or_default().push(event);
    }
    let mut prints = Vec::new();
    for row in rows {
        let facts = by_job.remove(&row.job.opening.id).unwrap_or_default();
        if let Some(evidence) = row.job.verify(facts)? {
            prints.push(row.summary(evidence));
        }
    }
    Ok(prints)
}
