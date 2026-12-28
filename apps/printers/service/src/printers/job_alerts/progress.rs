//! Thresholds are compared with the saved high-water mark, never an ETA.

use sea_query::{Expr, ExprTrait, LockType, Query};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::store::{self, Event};
use crate::{
    database::{Pool, Transaction, expressions::lock, query_tx},
    printers::status::PrinterStatus,
};

const PERCENT_MAX: u8 = 99;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Policy {
    pub(super) milestones: Vec<u8>,
    pub(super) near_end: u8,
    pub(super) milestones_enabled: bool,
    pub(super) near_end_enabled: bool,
    pub(super) bambu_error_enabled: bool,
}

impl Policy {
    pub(super) fn valid(&self) -> bool {
        (1..=PERCENT_MAX).contains(&self.near_end)
            && !self.milestones.is_empty()
            && self
                .milestones
                .iter()
                .all(|p| (1..self.near_end).contains(p))
            && self.milestones.is_sorted_by(|a, b| a < b)
    }

    fn crossed(
        &self,
        job: Uuid,
        earlier: f64,
        now: f64,
        near_end_sent: bool,
    ) -> Option<(Uuid, Event<'static>)> {
        let crossed = |percent| {
            let threshold = f64::from(percent) / 100.0;
            earlier < threshold && now >= threshold
        };
        if self.near_end_enabled && !near_end_sent && crossed(self.near_end) {
            return Some((
                Uuid::new_v5(&job, b"printer-alert:near-end"),
                Event::NearEnd(self.near_end),
            ));
        }
        self.milestones_enabled
            .then(|| self.milestones.iter().rev().copied().find(|p| crossed(*p)))
            .flatten()
            .map(|percent| {
                (
                    Uuid::new_v5(
                        &job,
                        format!("printer-alert:milestone:{percent}").as_bytes(),
                    ),
                    Event::Milestone(percent),
                )
            })
    }
}

#[derive(sqlx::FromRow)]
struct Mark {
    alert_progress: Option<f64>,
    alert_near_end: bool,
}

pub(in crate::printers) async fn note_progress(
    pool: &Pool,
    job: Uuid,
    update: &PrinterStatus,
) -> sqlx::Result<()> {
    let Some(value) = update.job_progress.filter(|p| {
        update.state != "unavailable"
            && update.verified_printing
            && update.job_state.as_deref() == Some("printing")
            && (0.0..=1.0).contains(p)
    }) else {
        return Ok(());
    };
    let mut tx = pool.begin().await?;
    let mut select = Query::select()
        .columns(["alert_progress", "alert_near_end"])
        .from("jobs")
        .and_where(Expr::col("id").eq(job))
        .and_where(Expr::col("ended_at").is_null())
        .take();
    lock(&mut select, tx.engine(), LockType::Update);
    let mark: Option<Mark> = query_tx!(&mut tx, select, query_as_with, fetch_optional)?;
    if let Some(mark) = mark.filter(|mark| mark.alert_progress.is_none_or(|old| old < value)) {
        advance(&mut tx, job, mark, value).await?;
    }
    tx.commit().await
}

async fn advance(tx: &mut Transaction<'_>, job: Uuid, mark: Mark, value: f64) -> sqlx::Result<()> {
    let mut near_end_sent = mark.alert_near_end;
    if let Some(earlier) = mark.alert_progress {
        let policy = store::locked_policy(tx).await?;
        if policy.valid()
            && let Some((id, event)) = policy.progress.crossed(job, earlier, value, near_end_sent)
        {
            near_end_sent |= matches!(event, Event::NearEnd(_));
            store::queue(tx, &policy, id, job, event).await?;
        }
    }
    let update = Query::update()
        .table("jobs")
        .value("alert_progress", value)
        .value("alert_near_end", near_end_sent)
        .and_where(Expr::col("id").eq(job))
        .take();
    query_tx!(tx, update, query_with, execute).map(drop)
}
