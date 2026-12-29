use super::{Live, PrinterStatus, Target};
use crate::printers::{hours::Evidence, moonraker::print_totals::Counter};

impl Live {
    /// Reuse the poll's per-job duration when there is no established device aggregate.
    pub(in crate::printers) async fn hours(
        &mut self,
        target: Target<'_>,
        status: &PrinterStatus,
    ) -> Evidence {
        match self {
            Self::Moonraker(live) => {
                match live.totals.poll(target, status.job_state.as_deref()).await {
                    Counter::Deferred => Evidence::Deferred,
                    Counter::Unavailable => Evidence::Unavailable,
                    Counter::Reported(total) => Evidence::Reported(total),
                }
            }
            // The duration and native ID are from the same status response. Moonraker's
            // print_stats and history ID are separate reads and cannot prove this pairing.
            // https://github.com/prusa3d/Prusa-Link-Web/blob/master/spec/openapi.yaml
            // Buddy's marlin_server persists job IDs and reports its pause-aware print_job_timer.
            Self::PrusaLink(_) => Evidence::job("prusalink", status),
            // This LAN report has no verified print-duration or cumulative print-time field.
            Self::Bambu(_) => Evidence::Unavailable,
        }
    }
}
