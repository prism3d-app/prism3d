//! Automation access is tied to the local Host that admitted the rule.
//! Neither this registration nor its recovery side implements notifications v1.

use std::sync::Arc;

use prism3d_contracts::{
    automations_v1::{self as rules, Evidence, Fact, Outcome, OutcomeOfDelivery, Problem, Trigger},
    host::automation_access_v1::{AdminHold, RunFence, RunHold, Verifier},
    snapshots_v1::History,
};
use prism3d_identity::sign_in::permissions::GrantFences;
use tokio::sync::{Mutex, OwnedRwLockReadGuard};

use super::{
    Attempt, Destination, Error, Photo, Pool, Receipt, Scope, Sender, SettingsKey, Transaction,
    source_revision, store, unavailable,
};
use crate::Host;

pub(crate) type InteractiveFence = Arc<Mutex<Transaction<'static>>>;

#[cfg(test)]
mod tests;

/// Deployment's independent witness for the actual local Host mount used
/// by this registration, not an assertion read from the restored database.
pub trait Lineage: Send + Sync {
    /// Keep the witnessed Host mount stable until the returned hold drops.
    /// # Errors
    /// Refuse unknown, divergent or otherwise unverifiable Host history.
    fn hold(&self) -> Result<HistoryHold, rules::Error>;
}

/// Verified history and exclusion against its replacement or reapproval.
pub struct HistoryHold {
    history: History,
    _guard: Box<dyn Send + Sync>,
}

impl HistoryHold {
    #[must_use]
    pub fn new(history: History, guard: impl Send + Sync + 'static) -> Self {
        Self {
            history,
            _guard: Box::new(guard),
        }
    }
}

struct HistoryCheck {
    expected: History,
    witness: Arc<dyn Lineage>,
}

impl HistoryCheck {
    fn hold(&self) -> Result<HistoryHold, rules::Error> {
        let hold = self.witness.hold()?;
        if hold.history != self.expected {
            return Err(Problem::Gap.into());
        }
        Ok(hold)
    }
}

/// Host's text-only operation for one local Automations registration.
pub struct Delivery {
    verifier: Verifier,
    sender: Arc<Sender>,
    fences: GrantFences,
    history: Arc<HistoryCheck>,
}

/// Receipt inspection has neither sender nor interactive authority.
pub struct Receipts {
    pool: Pool,
    history: Arc<HistoryCheck>,
}

pub(crate) fn bind(
    host: &Host,
    verifier: &Verifier,
    expected: History,
    witness: Arc<dyn Lineage>,
    key: Option<Arc<SettingsKey>>,
) -> (Delivery, Receipts) {
    let history = Arc::new(HistoryCheck { expected, witness });
    (
        Delivery {
            verifier: verifier.clone(),
            sender: Arc::new(Sender::new(host.pool.clone(), key, None)),
            fences: host.grant_fences.clone(),
            history: history.clone(),
        },
        Receipts {
            pool: host.pool.clone(),
            history,
        },
    )
}

/// Retain the authenticated Host transaction through Automations commit.
pub struct Admin {
    tx: InteractiveFence,
    _history: HistoryHold,
}

/// One rule revision's configured destination, never a provider address.
pub struct Bound {
    sender: Arc<Sender>,
    destination: Destination,
    trigger: Trigger,
    _configuration: OwnedRwLockReadGuard<()>,
    _history: HistoryHold,
    _permission: RunFence,
}

impl Delivery {
    /// # Errors
    /// Rejects foreign holds or unverifiable Host history.
    pub fn admin(&self, hold: &AdminHold) -> Result<Admin, rules::Error> {
        Ok(Admin {
            tx: self.verifier.admin_guard::<InteractiveFence>(hold)?.clone(),
            _history: self.history.hold()?,
        })
    }

    /// # Errors
    /// Rejects foreign holds, unavailable fences and stale destinations.
    pub async fn bind(&self, hold: &RunHold) -> Result<Bound, rules::Error> {
        let permission = self.verifier.hold_run(hold)?;
        let history = self.history.hold()?;
        let configuration = self
            .fences
            .notification_configuration()
            .try_read_owned()
            .or(Err(Problem::Unavailable))?;
        let rule = hold.status().rule;
        let destination = destination(rule.notify);
        // The DB check orders us after any pending commit whose HTTP
        // client was cancelled. The local fence excludes subsequent edits.
        let mut tx = self
            .sender
            .pool
            .begin_fence()
            .await
            .map_err(unavailable)
            .map_err(refusal)?;
        check(&mut tx, destination).await.map_err(refusal)?;
        tx.commit().await.map_err(unavailable).map_err(refusal)?;
        Ok(Bound {
            sender: self.sender.clone(),
            destination,
            trigger: rule.trigger,
            _configuration: configuration,
            _history: history,
            _permission: permission,
        })
    }
}

impl Admin {
    /// A current Admin may see historical opaque references even after removal.
    /// Enabling or previewing separately checks the exact usable revision.
    /// # Errors
    /// Rejects stale/disabled destination or source revisions.
    pub async fn enabled(&self, selected: rules::Destination) -> Result<(), rules::Error> {
        let mut tx = self.tx.lock().await;
        check(&mut tx, destination(selected)).await.map_err(refusal)
    }
}

impl Bound {
    /// # Errors
    /// Returns only definite pre-dispatch refusals, never a lost reply.
    pub async fn send(
        &self,
        action: rules::ActionId,
        fact: Fact,
    ) -> Result<OutcomeOfDelivery, Problem> {
        let text = message(self.trigger, fact.evidence).ok_or(Problem::Gap)?;
        delivery_outcome(
            self.sender
                .attempt(attempt(action, self.destination), text, Photo::Off)
                .await,
        )
    }
}

impl Receipts {
    /// # Errors
    /// Refuses unverifiable Host lineage or a stale original revision.
    pub async fn receipt(
        &self,
        action: rules::ActionId,
        selected: rules::Destination,
    ) -> Result<Option<OutcomeOfDelivery>, rules::Error> {
        let _history = self.history.hold()?;
        let receipt = attempt(action, destination(selected))
            .receipt(&self.pool)
            .await
            .map_err(refusal)?;
        Ok(receipt.map(outcome))
    }
}

async fn check(tx: &mut Transaction<'_>, destination: Destination) -> Result<(), Error> {
    let target = store::target(tx, destination).await?;
    if let Some(revision) = target.source_revision
        && source_revision(tx).await.map_err(unavailable)? != Some(revision)
    {
        return Err(Error::Changed);
    }
    Ok(())
}

fn destination(selected: rules::Destination) -> Destination {
    Destination {
        id: selected.id.0.into(),
        revision: selected.revision.0.into(),
    }
}

fn attempt(action: rules::ActionId, destination: Destination) -> Attempt {
    Attempt {
        caller: Scope::Automations,
        action: action.0.into(),
        destination,
    }
}

fn message(trigger: Trigger, evidence: Evidence) -> Option<&'static str> {
    match (trigger, evidence) {
        (Trigger::Job { outcome, .. }, Evidence::Job(result))
            if outcome.is_none_or(|expected| expected == result) =>
        {
            Some(match result {
                Outcome::Finished => "Prism3D: An automation matched a finished job.",
                Outcome::Failed => "Prism3D: An automation matched a failed job.",
                Outcome::Stopped => "Prism3D: An automation matched a stopped job.",
            })
        }
        (Trigger::DryingCompleted { .. }, Evidence::DryingCompleted) => {
            Some("Prism3D: An automation matched a completed drying session.")
        }
        (Trigger::Reading { .. }, Evidence::Measured(value)) if value.is_finite() => {
            Some("Prism3D: An automation matched a measured reading.")
        }
        _ => None,
    }
}

fn delivery_outcome(result: Result<Receipt, Error>) -> Result<OutcomeOfDelivery, Problem> {
    match result {
        Ok(receipt) => Ok(outcome(receipt)),
        Err(Error::Changed | Error::Disabled) => Err(Problem::Missing),
        Err(Error::LedgerFull) => Err(Problem::JournalFull),
        Err(Error::Forbidden) => Err(Problem::Revoked),
        Err(Error::Invalid) => Err(Problem::Gap),
        // A failed ledger read may hide a prior send. It cannot
        // establish non-delivery or permit a fresh action.
        Err(Error::Unavailable) => Ok(OutcomeOfDelivery::Uncertain),
    }
}

fn outcome(receipt: Receipt) -> OutcomeOfDelivery {
    match receipt {
        Receipt::Delivered => OutcomeOfDelivery::Delivered,
        Receipt::Failed => OutcomeOfDelivery::Failed,
        Receipt::Uncertain => OutcomeOfDelivery::Uncertain,
    }
}

fn refusal(error: Error) -> rules::Error {
    match error {
        Error::Changed | Error::Disabled => Problem::Missing.into(),
        Error::LedgerFull => Problem::JournalFull.into(),
        Error::Unavailable => Problem::Unavailable.into(),
        Error::Forbidden => rules::Error::Forbidden,
        Error::Invalid => rules::Error::Invalid,
    }
}
