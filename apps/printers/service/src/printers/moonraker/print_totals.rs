//! Moonraker's documented resettable history aggregate (finalized jobs only).
//! https://moonraker.readthedocs.io/en/latest/external_api/history/#get-job-totals

use serde::Deserialize;
use tokio::time::{Duration, Instant};

use crate::printers::{direct_client, hours::Reported, protocol::Target};

use super::request;

/// The active job/status poll already runs every two seconds. The aggregate changes on job
/// settlement; read it promptly at a terminal transition and periodically while connected.
const EVERY: Duration = Duration::from_secs(30);
/// Auxiliary telemetry must not hold the session's control inbox for a normal HTTP deadline.
const TIMEOUT: Duration = Duration::from_secs(1);
/// Only the two numeric fields matter. Bound optional auxiliary history in the same response.
const MAX_REPORT_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(in crate::printers) struct Totals {
    next: Option<Instant>,
    terminal: bool,
}

pub(in crate::printers) enum Counter {
    Deferred,
    Unavailable,
    Reported(Reported),
}

impl Totals {
    pub(in crate::printers) async fn poll(
        &mut self,
        target: Target<'_>,
        state: Option<&str>,
    ) -> Counter {
        let terminal = matches!(state, Some("complete" | "cancelled" | "error"));
        let ended = terminal && !self.terminal;
        self.terminal = terminal;
        let now = Instant::now();
        if !ended && self.next.is_some_and(|next| next > now) {
            return Counter::Deferred;
        }
        self.next = Some(now + EVERY);
        if let Some(value) = read(target).await {
            Counter::Reported(value)
        } else {
            Counter::Unavailable
        }
    }

    pub(super) fn disconnected(&mut self) {
        // Ask again immediately when the device recovers.
        self.next = None;
        self.terminal = false;
    }
}

async fn read(target: Target<'_>) -> Option<Reported> {
    let mut response = request(
        direct_client()?,
        &format!("{}/server/history/totals", target.address),
        target.secret,
    )
    .header(reqwest::header::CACHE_CONTROL, "no-cache")
    .timeout(TIMEOUT)
    .send()
    .await
    .ok()?
    .error_for_status()
    .ok()?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > MAX_REPORT_BYTES.saturating_sub(body.len()) {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    parse(&body)
}

fn parse(body: &[u8]) -> Option<Reported> {
    let response: Response = serde_json::from_slice(body).ok()?;
    let totals = response.result.job_totals;
    Reported::new(totals.total_print_time, totals.total_jobs)
}

#[derive(Deserialize)]
struct Response {
    result: ResultBody,
}

#[derive(Deserialize)]
struct ResultBody {
    job_totals: JobTotals,
}

#[derive(Deserialize)]
struct JobTotals {
    total_print_time: f64,
    total_jobs: i64,
}

#[cfg(test)]
mod tests {
    use axum::Router;
    use axum::routing::get;

    use super::{Counter, MAX_REPORT_BYTES, Target, Totals, parse};
    use crate::startup_tests::listener;

    #[test]
    fn wall_time_power_on_time_and_invalid_totals_are_not_print_evidence() {
        for payload in [
            br#"{"result":{"job_totals":{"total_jobs":2,"total_time":480,"uptime":600}}}"#
                .as_slice(),
            br#"{"result":{"job_totals":{"total_jobs":2,"total_print_time":-1}}}"#.as_slice(),
            br#"{"result":{"job_totals":{"total_jobs":-2,"total_print_time":480}}}"#.as_slice(),
            br#"{"result":{"job_totals":{"total_jobs":2,"total_print_time":"480"}}}"#.as_slice(),
        ] {
            assert!(parse(payload).is_none());
        }
    }

    #[tokio::test]
    async fn a_recovery_retries_the_bounded_history_read_without_waiting_for_the_next_tick() {
        let (address, server) = listener(Router::new().route(
            "/server/history/totals",
            get(|| async { " ".repeat(MAX_REPORT_BYTES + 1) }),
        ))
        .await;
        let target = || Target {
            address: &address,
            username: None,
            secret: None,
            serial: None,
        };
        let mut totals = Totals::default();
        assert!(matches!(
            totals.poll(target(), None).await,
            Counter::Unavailable
        ));
        assert!(matches!(
            totals.poll(target(), None).await,
            Counter::Deferred
        ));
        totals.disconnected();
        assert!(matches!(
            totals.poll(target(), None).await,
            Counter::Unavailable
        ));
        server.abort();
    }
}
