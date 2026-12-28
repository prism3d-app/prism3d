//! Timers schedule a read. Only contiguous measured evidence can satisfy one.

use std::{collections::VecDeque, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::automations_v1::{
    ConditionResult, Decision, Error, Evaluation, Evidence, Fact, Metric, Problem,
    ReadingCondition, Resource, Rule, Run, Skip, Status, Threshold, Trigger,
};
use prism3d_contracts::host::automation_access_v1::Authority;
use prism3d_contracts::observations::measurements_v1::{Observation, Quality, Reading};
use serde::{Deserialize, Serialize};

use crate::{
    input::{Checkpoint, fact},
    ports::Measurements,
};

// Require a measured sample at least every minute. The user's chosen duration
// may span at most one day; never add unchecked outside durations to a clock.
const MAX_GAP: TimeDelta = TimeDelta::seconds(60);
const MAX_DURATION: Duration = Duration::from_secs(86_400);
// Only the recent explanation window rotates; receipts and intents are separate.
const HISTORY: usize = 64;

#[derive(Serialize, Deserialize)]
pub(crate) struct State {
    #[serde(default)]
    pub name: String,
    pub status: Status,
    pub authority: Authority,
    pub checkpoint: Option<Checkpoint>,
    pub condition: Option<Checkpoint>,
    pub enabled_at: DateTime<Utc>,
    pub progress: Progress,
    pub history: VecDeque<Run>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Progress {
    last: Option<DateTime<Utc>>,
    since: Option<DateTime<Utc>>,
    // The existing journal records the sustained trigger's one-shot latch.
    #[serde(rename = "notified")]
    fired: bool,
}

pub(crate) fn validate(rule: Rule) -> Result<(), Error> {
    if let Trigger::Reading {
        threshold: Some(condition),
        ..
    } = rule.trigger
        && (!condition.above.is_finite() || condition.sustained > MAX_DURATION)
    {
        return Err(Error::Invalid);
    }
    if let Some(test) = rule.condition
        && (!compatible(test)
            || matches!(rule.trigger, Trigger::Reading { binding, .. } if binding == test.binding))
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

// Validate what is knowable without a live assignment, including on disable.
// The owner additionally checks the place kind and exact capability on use.
fn compatible(test: ReadingCondition) -> bool {
    let resource = match test.resource {
        Resource::Printer(machine) => {
            !machine.0.is_nil() && matches!(test.metric, Metric::Watts | Metric::KilowattHours)
        }
        Resource::Location(place) => !place.0.is_nil(),
    };
    resource
        && !test.binding.0.is_nil()
        && test.above.is_finite()
        && (test.metric != Metric::HumidityPercent || (0.0..=100.0).contains(&test.above))
}

fn compare(sample: Option<Observation>, time: DateTime<Utc>, above: f64) -> ConditionResult {
    let Some(sample) = sample else {
        return ConditionResult::Missing;
    };
    let evidence = fact(sample);
    match sample.reading {
        Reading::Unavailable => ConditionResult::Unavailable(evidence),
        Reading::Available {
            quality: Quality::Estimated,
            ..
        } => ConditionResult::Estimated(evidence),
        Reading::Available { .. } if time - evidence.at > MAX_GAP => {
            ConditionResult::Stale(evidence)
        }
        Reading::Available { value, .. } if value.get() > above => {
            ConditionResult::Passed(evidence)
        }
        Reading::Available { .. } => ConditionResult::NotAbove(evidence),
    }
}

impl State {
    pub fn stop(&mut self, problem: Problem) {
        self.status.problem = Some(problem);
        if problem == Problem::Unavailable {
            return;
        }
        self.progress = Progress::default();
        self.status.deadline = None;
    }

    pub fn remember(&mut self, run: Run) {
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(run);
    }

    pub async fn evaluate(
        &mut self,
        fact: Fact,
        tail: bool,
        now: DateTime<Utc>,
        condition: Option<&Measurements>,
    ) -> Result<Evaluation, Error> {
        let mut decision = if fact.revision.get() > 1 {
            Decision::Skip(Skip::Correction)
        } else {
            match self.status.rule.trigger {
                Trigger::Job {
                    outcome: Some(required),
                    ..
                } if fact.evidence != Evidence::Job(required) => {
                    Decision::Skip(Skip::ConditionFalse)
                }
                Trigger::Job { .. } | Trigger::DryingCompleted { .. } => Decision::Notify,
                Trigger::Reading { threshold, .. } => self.reading(fact, threshold, tail, now)?,
            }
        };
        // A failed gate settles this trigger too. Only a fresh trigger may
        // test again; a correction or a later sample cannot reopen the run.
        let mut result = None;
        if decision == Decision::Notify
            && let Some(test) = self.status.rule.condition
        {
            let checkpoint = self.condition.as_mut().ok_or(Problem::Gap)?;
            let sample = condition
                .ok_or(Problem::Missing)?
                .at(checkpoint, fact.at, MAX_GAP)
                .await?;
            let outcome = compare(sample, fact.at, test.above);
            decision = match outcome {
                ConditionResult::Passed(_) => Decision::Notify,
                ConditionResult::NotAbove(_) => Decision::Skip(Skip::ConditionFalse),
                ConditionResult::Missing
                | ConditionResult::Stale(_)
                | ConditionResult::Unavailable(_)
                | ConditionResult::Estimated(_) => Decision::Skip(Skip::Unknown),
            };
            result = Some(outcome);
        }
        Ok(Evaluation {
            fact,
            since: self.progress.since,
            condition: result,
            decision,
        })
    }

    fn reading(
        &mut self,
        fact: Fact,
        threshold: Option<Threshold>,
        tail: bool,
        now: DateTime<Utc>,
    ) -> Result<Decision, Error> {
        let previous = self.progress.last;
        if fact.at < self.enabled_at
            || fact.at > now
            || previous.is_some_and(|last| fact.at <= last)
        {
            self.interrupt();
            return Ok(Decision::Skip(Skip::Interrupted));
        }
        self.progress.last = Some(fact.at);
        if previous.is_some_and(|last| fact.at - last > MAX_GAP) {
            self.interrupt();
        }
        let Evidence::Measured(value) = fact.evidence else {
            self.interrupt();
            return Ok(Decision::Skip(Skip::Unknown));
        };
        if tail && now - fact.at > MAX_GAP {
            self.interrupt();
            return Ok(Decision::Skip(Skip::Interrupted));
        }
        let Some(condition) = threshold else {
            return Ok(if tail {
                Decision::Notify
            } else {
                Decision::Skip(Skip::Interrupted)
            });
        };
        self.threshold(fact.at, value, condition, tail)
    }

    fn threshold(
        &mut self,
        at: DateTime<Utc>,
        value: f64,
        condition: Threshold,
        tail: bool,
    ) -> Result<Decision, Error> {
        if value <= condition.above {
            self.interrupt();
            return Ok(Decision::Skip(Skip::ConditionFalse));
        }
        if self.progress.fired {
            let reason = if self.status.rule.condition.is_some() {
                Skip::AlreadyEvaluated
            } else {
                Skip::AlreadyNotified
            };
            return Ok(Decision::Skip(reason));
        }
        let start = *self.progress.since.get_or_insert(at);
        let Ok(duration) = TimeDelta::from_std(condition.sustained) else {
            return Err(Error::Invalid);
        };
        let deadline = start.checked_add_signed(duration).ok_or(Error::Invalid)?;
        if !tail || at < deadline {
            self.status.deadline = Some(deadline);
            return Ok(Decision::Skip(Skip::Waiting));
        }
        self.progress.fired = true;
        self.status.deadline = None;
        Ok(Decision::Notify)
    }

    pub fn expire_silence(&mut self, now: DateTime<Utc>) {
        if self.progress.last.is_some_and(|last| now - last > MAX_GAP) {
            self.interrupt();
        }
    }

    fn interrupt(&mut self) {
        self.progress.since = None;
        self.progress.fired = false;
        self.status.deadline = None;
    }
}
