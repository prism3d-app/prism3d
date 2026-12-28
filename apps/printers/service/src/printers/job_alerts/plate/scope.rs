//! A plate check's frame belongs to one printer, calibration and observation.
//! The advisory can still be displayed when this stricter send scope is lost.

use sea_query::{Expr, ExprTrait, LockType, Query};
use uuid::Uuid;

use crate::database::{Transaction, expressions::lock, query_tx};

#[derive(Clone, Copy)]
pub(super) enum Trigger {
    Manual,
    Preparation { binding: Uuid, job: Uuid },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Scope {
    pub printer: Uuid,
    pub job: Option<Uuid>,
    bed: Uuid,
    binding: Uuid,
    calibration: Uuid,
    still: Uuid,
}

#[derive(sqlx::FromRow)]
struct Printer {
    connection_revision: Uuid,
    bed_revision: Uuid,
    job_state: Option<String>,
    protocol: Option<String>,
    pre_print_enabled: bool,
    preparation_job: Option<Uuid>,
}

impl Printer {
    async fn lock(
        tx: &mut Transaction<'_>,
        printer: Uuid,
        calibration: Uuid,
        still: Uuid,
    ) -> sqlx::Result<Option<Self>> {
        let mut statement = Query::select()
            .columns([
                "connection_revision",
                "bed_revision",
                "job_state",
                "protocol",
                "pre_print_enabled",
                "preparation_job",
            ])
            .from("printers")
            .and_where(Expr::col("id").eq(printer))
            .and_where(Expr::col("address").is_not_null())
            .and_where(Expr::col("plate_check_revision").eq(calibration))
            .and_where(Expr::col("still_revision").eq(still))
            .take();
        lock(&mut statement, tx.engine(), LockType::Share);
        query_tx!(tx, statement, query_as_with, fetch_optional)
    }

    async fn active_job(
        tx: &mut Transaction<'_>,
        printer: Uuid,
    ) -> sqlx::Result<Option<(Uuid, Uuid, bool)>> {
        let mut active = Query::select()
            .columns(["id", "observed_binding"])
            .expr(Expr::col("printer_job_id").is_not_null())
            .from("jobs")
            .and_where(Expr::col("printer_id").eq(printer))
            .and_where(Expr::col("ended_at").is_null())
            .take();
        lock(&mut active, tx.engine(), LockType::Share);
        query_tx!(tx, active, query_as_with, fetch_optional)
    }

    fn permits(&self, job: Option<Uuid>, trigger: Trigger) -> bool {
        match trigger {
            Trigger::Manual => true,
            Trigger::Preparation {
                binding,
                job: expected,
            } => {
                job == Some(expected)
                    && self.preparation_job == job
                    && self.connection_revision == binding
                    && self.protocol.as_deref() == Some("bambu")
                    && self.pre_print_enabled
            }
        }
    }
}

impl Scope {
    pub(super) async fn read(
        tx: &mut Transaction<'_>,
        printer: Uuid,
        calibration: Uuid,
        still: Uuid,
        trigger: Trigger,
    ) -> sqlx::Result<Option<Self>> {
        let Some(row) = Printer::lock(tx, printer, calibration, still).await? else {
            return Ok(None);
        };
        let running = matches!(row.job_state.as_deref(), Some("printing" | "paused"));
        let job = match Printer::active_job(tx, printer).await? {
            Some((job, binding, true)) if running && binding == row.connection_revision => {
                Some(job)
            }
            None if !running => None,
            _ => return Ok(None),
        };
        Ok(row.permits(job, trigger).then_some(Self {
            printer,
            job,
            bed: row.bed_revision,
            binding: row.connection_revision,
            calibration,
            still,
        }))
    }

    pub(super) async fn current(
        self,
        tx: &mut Transaction<'_>,
        trigger: Trigger,
    ) -> sqlx::Result<bool> {
        Ok(
            Self::read(tx, self.printer, self.calibration, self.still, trigger).await?
                == Some(self),
        )
    }
}
