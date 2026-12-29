use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::{StreamExt, stream};
use prism3d_contracts::automations_v1::{
    ActionId, Decision, Delivery, Error, Evaluation, Fact, Mode, OutcomeOfDelivery, Problem,
    RuleId, Run, Status,
};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};
use uuid::Uuid;

use crate::{
    Automations, bounded,
    ports::{Execution, Input, Inputs},
    store::{Journal, Row, Store},
};

// Match the native router's periodic recovery interval. Four independent
// readers keep a stalled destination from occupying the entire sweep.
const PERIOD: Duration = Duration::from_secs(2);
const PARALLEL: usize = 4;
// No retry after the marker, even when the Host reply is lost.
const SEND_LIMIT: Duration = Duration::from_secs(5);

pub(super) struct Plan {
    pub(super) evaluations: Vec<Evaluation>,
    changed: bool,
    new_record: bool,
}

impl Plan {
    // Only execution needs journal slots. A read-only preview must still
    // explain the input at which the worker stopped.
    async fn check_capacity(&self, store: &Store, status: Status) -> Result<(), Error> {
        if self.new_record {
            store.check_record_budget(status.revision).await?;
        }
        if self
            .evaluations
            .iter()
            .any(|e| e.decision == Decision::Notify)
        {
            store.check_attempt_budget(status.id).await?;
        }
        Ok(())
    }
}

impl Automations {
    /// The release subscribes before starting this future and owns its
    /// lifetime. Lag, startup and periodic checks all take the same path.
    /// # Errors
    /// Store failure or loss of deployment custody stops the loop for
    /// supervision. Individual rule dependency failures do not.
    pub async fn run(&self, mut hints: watch::Receiver<()>) -> Result<(), Error> {
        let mut connected = true;
        loop {
            let wake = self.reconcile().await?;
            let now = self.access.now();
            let wait = wake
                .filter(|at| *at > now)
                .map(|at| (at - now).to_std().unwrap_or(PERIOD).min(PERIOD))
                .unwrap_or(PERIOD);
            tokio::select! {
                _ = sleep(wait) => {}
                result = hints.changed(), if connected => connected = result.is_ok(),
            }
        }
    }

    /// Reconcile one bounded page per enabled rule, returning the earliest
    /// pending evidence check. No hint or timer contains action authority.
    /// # Errors
    /// Reports storage or deployment failure. A missing deployment permit
    /// is not a rule problem and must never be written into a suspect store.
    pub async fn reconcile(&self) -> Result<Option<DateTime<Utc>>, Error> {
        let _sweep = self.sweep.lock().await;
        // Check even an empty installation. Reacquire for each rule instead
        // of excluding a restore for the duration of an entire sweep.
        let rows = {
            let _custody = self.live_custody()?;
            self.store.list().await?
        };
        let mut checks = stream::iter(rows.into_iter().map(|row| self.check(row.state.status.id)))
            .buffer_unordered(PARALLEL);
        let mut earliest = None;
        let mut error = None;
        while let Some(result) = checks.next().await {
            match result {
                Ok(Some(deadline)) => {
                    earliest = Some(earliest.map_or(deadline, |at: DateTime<Utc>| at.min(deadline)))
                }
                Ok(None) => {}
                Err(failure) => error = Some(failure),
            }
        }
        error.map_or(Ok(earliest), Err)
    }

    async fn check(&self, id: RuleId) -> Result<Option<DateTime<Utc>>, Error> {
        let _guard = self.fence(id).await;
        let _custody = self.live_custody()?;
        // An administrator may have deleted a rule since the sweep began.
        let Some(row) = self.store.get(id).await? else {
            return Ok(None);
        };
        let status = row.state.status;
        if row.deleted
            || status.rule.mode == Mode::Disabled
            || status.problem.is_some_and(|p| p != Problem::Unavailable)
        {
            return Ok(None);
        }
        self.advance(row).await
    }

    // Called only while check owns the rule fence and live custody.
    async fn advance(&self, mut row: Row) -> Result<Option<DateTime<Utc>>, Error> {
        let status = row.state.status;
        let result = bounded(async {
            let (host, grant) = self.access.permissions();
            let permission = host.background(grant, status, row.state.authority).await?;
            let lease = self.access.execution(&permission).await?;
            let plan = self.plan(&mut row, &lease.inputs).await?;
            plan.check_capacity(&self.store, status).await?;
            Ok((permission, lease, plan))
        })
        .await;
        let failure = match result {
            Ok((_permission, lease, plan)) => {
                if !plan.changed {
                    return Ok(row.state.status.deadline);
                }
                match self.record(&mut row, lease, plan.evaluations).await {
                    Ok(()) => return Ok(row.state.status.deadline),
                    Err(Error::Dependency(Problem::JournalFull)) => Problem::JournalFull,
                    Err(error) => return Err(error),
                }
            }
            Err(Error::Dependency(problem)) => problem,
            Err(Error::Forbidden) => Problem::Revoked,
            Err(Error::Conflict | Error::Invalid | Error::Limit) => Problem::Gap,
            Err(Error::Store) => return Err(Error::Store),
        };
        // Discard provisional progress, including a last-slot race at commit.
        row = self.load(status.id).await?;
        if status.problem != Some(failure) {
            row.state.stop(failure);
            self.store.commit(&mut row, &[], Journal::None).await?;
        }
        Ok(row.state.status.deadline)
    }

    pub(super) async fn plan(&self, row: &mut Row, inputs: &Inputs) -> Result<Plan, Error> {
        let status = row.state.status;
        let after = row.state.checkpoint.ok_or(Error::Invalid)?;
        let progress = row.state.progress;
        inputs.verify_condition(status, row.state.condition)?;
        let page = inputs.trigger.page(status, after).await?;
        let known = self.store.known(row, &page.facts).await?;
        let now = self.access.now();
        let mut evaluations = Vec::new();
        for (index, fact) in page.facts.iter().enumerate() {
            if known
                .get(&fact.id.0)
                .is_some_and(|revision| *revision >= fact.revision)
            {
                continue;
            }
            let tail = !page.more && index + 1 == page.facts.len();
            evaluations.push(
                row.state
                    .evaluate(*fact, tail, now, inputs.condition.as_deref())
                    .await?,
            );
        }
        if !page.more {
            row.state.expire_silence(now);
        }
        row.state.status.problem = None;
        row.state.checkpoint = Some(page.next);
        // A silent interval can clear the notification latch without a
        // deadline or a new cursor. A late sample must see that reset.
        let changed =
            (page.next, row.state.progress, row.state.status) != (after, progress, status);
        // Corrections replace an existing receipt even at capacity.
        let new_record =
            matches!(inputs.trigger, Input::Records { .. }) && known.len() < page.facts.len();
        Ok(Plan {
            changed,
            evaluations,
            new_record,
        })
    }

    async fn record(
        &self,
        row: &mut Row,
        lease: Execution,
        evaluations: Vec<Evaluation>,
    ) -> Result<(), Error> {
        let status = row.state.status;
        let mut attempt = Journal::None;
        // Advance past stale redelivery without lowering its highest revision.
        let mut facts: Vec<Fact> = Vec::with_capacity(evaluations.len());
        for evaluation in evaluations {
            facts.push(evaluation.fact);
            let delivery = (evaluation.decision == Decision::Notify).then(|| Delivery {
                action: ActionId(Uuid::new_v4()),
                outcome: OutcomeOfDelivery::Uncertain,
            });
            let run = Run {
                revision: status.revision,
                rule: status.rule,
                evaluated_at: self.access.now(),
                evaluation,
                delivery,
            };
            if delivery.is_some() {
                attempt = Journal::Start(run);
            }
            row.state.remember(run);
        }
        // The enabled revision, cursor, receipts, timer and uncertain marker
        // become durable together, before the only call that may notify.
        self.store.commit(row, &facts, attempt).await?;
        if let Journal::Start(mut run) = attempt {
            let delivery = run.delivery.as_mut().ok_or(Error::Store)?;
            let send = lease.destination.send(delivery.action, run.evaluation.fact);
            delivery.outcome = match timeout(SEND_LIMIT, send).await {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(problem)) => {
                    row.state.stop(problem);
                    OutcomeOfDelivery::Failed
                }
                Err(_) => OutcomeOfDelivery::Uncertain,
            };
            *row.state.history.back_mut().ok_or(Error::Store)? = run;
            self.store.commit(row, &[], Journal::Finish(run)).await?;
        }
        Ok(())
    }
}
