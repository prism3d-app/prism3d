use uuid::Uuid;

use super::{Jobs, PrinterStatus, names_a_job, same};
use crate::{database::Pool, printers::job_alerts};

impl Jobs {
    pub(super) async fn note_alert_progress(
        &self,
        pool: &Pool,
        update: &PrinterStatus,
    ) -> sqlx::Result<()> {
        if let Some(open) = &self.open
            && names_a_job(update)
            && same(open, update)
        {
            job_alerts::note_progress(pool, open.id, update).await?;
        }
        Ok(())
    }

    /// A camera attachment needs an uninterrupted observation of this native
    /// run. The job journal's filename fallback is not photo evidence.
    pub(in crate::printers) fn alert_photo_job(&self, update: &PrinterStatus) -> Option<Uuid> {
        if !self.continuous || update.state == "unavailable" {
            return None;
        }
        let job = match update.job_state.as_deref() {
            Some("printing" | "paused") => self.open.as_ref(),
            Some("complete") => self.ended.as_ref(),
            _ => None,
        }?;
        let native = update.job_id.as_deref().filter(|value| !value.is_empty())?;
        let consistent_name = job
            .name
            .as_ref()
            .zip(update.job_name.as_ref())
            .is_none_or(|(old, new)| old == new);
        (job.printer_job_id.as_deref() == Some(native) && consistent_name).then_some(job.id)
    }
}
