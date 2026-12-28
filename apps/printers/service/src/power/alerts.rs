//! Machine-owned opt-in policy. Samples enter only from the existing
//! capability refresh; this path has no equipment or notification commands.

mod http;
mod store;
#[cfg(test)]
mod tests;
mod worker;

use std::{sync::Arc, time::Duration};

use prism3d_contracts::{
    host::devices_v1::{Assignment, DeviceError, Evidence, Freshness, MeterSource, Sample},
    observations::measurements_v1::{Quality, Reading, Unit},
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    app::Runtime,
    database::Pool,
    printers::job_alerts::{Selection, Sender, valid_destinations, valid_template},
};

pub(crate) use http::routes;

const WATTS: &str = "{watts}";
// Bound intent work on the existing monitor; delivery has its own worker.
const OBSERVE_BUDGET: Duration = Duration::from_secs(1);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    binding: Uuid,
    source_revision: Uuid,
    threshold: f64,
    destinations: Vec<Selection>,
    message: String,
}

impl Configuration {
    fn valid(&self) -> bool {
        self.threshold.is_finite()
            && self.threshold >= 0.0
            && !self.destinations.is_empty()
            && valid_destinations(&self.destinations)
            && valid_template(&self.message, Some(WATTS))
    }
}

#[derive(Serialize, sqlx::FromRow)]
struct Policy {
    printer_id: Uuid,
    revision: Uuid,
    binding: Uuid,
    source_revision: Uuid,
    threshold: f64,
    #[sqlx(json)]
    destinations: Vec<Selection>,
    message: String,
    enabled: bool,
    #[serde(skip)]
    active: bool,
    #[serde(skip)]
    after_ns: i64,
}

#[derive(Clone)]
pub struct Inputs {
    pool: Pool,
    source: MeterSource,
}

pub(crate) struct Alerts {
    inputs: Inputs,
    sender: Arc<Sender>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Alerts {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Runtime {
    /// Use the existing Machines text registration, with an independent
    /// power outbox. The returned input is wired into its existing monitor.
    #[must_use]
    pub fn with_power_alerts(mut self, source: MeterSource) -> (Self, Option<Inputs>) {
        let Some(job_alerts) = &self.0.job_alerts else {
            return (self, None);
        };
        let inputs = Inputs {
            pool: self.0.pool.clone(),
            source,
        };
        let sender = job_alerts.sender.clone();
        let task = tokio::spawn(worker::run(inputs.clone(), sender.clone()));
        self.0.power_alerts = Some(Arc::new(Alerts {
            inputs: inputs.clone(),
            sender,
            task,
        }));
        (self, Some(inputs))
    }
}

fn measured(sample: Sample) -> Option<f64> {
    match sample.evidence() {
        Evidence::Measurement {
            unit: Unit::Watts,
            reading:
                Reading::Available {
                    value,
                    quality: Quality::Measured,
                    ..
                },
        } => Some(value.get()),
        _ => None,
    }
}

fn candidate(
    policy: &Policy,
    assignment: Assignment,
    samples: &[Sample],
) -> Option<(Sample, i64, f64)> {
    let mut matching = samples
        .iter()
        .copied()
        .filter(|sample| sample.target().endpoint == assignment.endpoint);
    let sample = matching.next()?;
    let at = sample.observed_at().timestamp_nanos_opt()?;
    let valid = matching.next().is_none()
        && Uuid::from(sample.target().revision) == policy.source_revision
        && at > policy.after_ns
        && sample.observed_at() >= assignment.from;
    Some((sample, at, measured(sample)?)).filter(|_| valid)
}

impl Inputs {
    /// Ingest only measurements from this poll. Missing or refused evidence
    /// leaves the durable episode untouched; don't infer recovery from a gap.
    pub async fn observe(&self, samples: Vec<Sample>) {
        match tokio::time::timeout(OBSERVE_BUDGET, self.record(&samples)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(%error, "could not record printer power alert intent"),
            Err(_) => tracing::warn!("printer power alert intent could not be verified in time"),
        }
    }

    async fn record(&self, samples: &[Sample]) -> sqlx::Result<()> {
        for policy in store::policies(&self.pool, true).await? {
            if let Err(error) = self.record_policy(&policy, samples).await {
                tracing::warn!(%error, printer = %policy.printer_id, "could not record meter evidence");
            }
        }
        Ok(())
    }

    async fn record_policy(&self, policy: &Policy, samples: &[Sample]) -> sqlx::Result<()> {
        let Some(assignment) = store::meter(&self.pool, policy).await? else {
            return Ok(());
        };
        let Some((sample, at, watts)) = candidate(policy, assignment, samples) else {
            return Ok(());
        };
        let hold = match self.source.hold(assignment.endpoint).await {
            Ok(hold) => hold,
            Err(DeviceError::SourceChanged | DeviceError::BindingChanged) => return Ok(()),
            Err(error) => return Err(store::device_error(error)),
        };
        if hold.target != sample.target()
            || hold.sample != Some(sample)
            || sample.freshness(hold.now) != Freshness::Fresh
        {
            return Ok(());
        }
        let mut tx = self.pool.begin_read_committed().await?;
        if super::store::meter(&mut tx, policy.printer_id, policy.binding)
            .await
            .map_err(store::device_error)?
            != Some(assignment)
        {
            return Ok(());
        }
        store::observe(&mut tx, policy, at, watts).await?;
        // Don't cancel or release the source fence during a possibly
        // committing database write when the monitor's time budget expires.
        tokio::spawn(async move {
            let committed = tx.commit().await;
            drop(hold);
            committed
        })
        .await
        .map_err(|error| sqlx::Error::Protocol(error.to_string()))?
    }
}
