//! Timers schedule a read. Only contiguous measured evidence can satisfy one.

use std::{collections::VecDeque, time::Duration};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::automations_v1::{
    Decision, Error, Evaluation, Evidence, Fact, Problem, Run, Skip, Status, Threshold, Trigger,
};
use prism3d_contracts::host::automation_access_v1::Authority;
use serde::{Deserialize, Serialize};

use crate::input::Checkpoint;

// Require a measured sample at least every minute. The user's chosen duration
// may span at most one day; never add unchecked outside durations to a clock.
const MAX_GAP: TimeDelta = TimeDelta::seconds(60);
const MAX_DURATION: Duration = Duration::from_secs(86_400);
// Only the recent explanation window rotates; receipts and intents are separate.
const HISTORY: usize = 64;

#[derive(Serialize, Deserialize)]
pub(crate) struct State {
    pub status: Status,
    pub authority: Authority,
    pub checkpoint: Option<Checkpoint>,
    pub enabled_at: DateTime<Utc>,
    pub progress: Progress,
    pub history: VecDeque<Run>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Progress {
    last: Option<DateTime<Utc>>,
    since: Option<DateTime<Utc>>,
    notified: bool,
}

pub(crate) fn validate(trigger: Trigger) -> Result<(), Error> {
    if let Trigger::Reading {
        threshold: Some(condition),
        ..
    } = trigger
        && (!condition.above.is_finite() || condition.sustained > MAX_DURATION)
    {
        return Err(Error::Invalid);
    }
    Ok(())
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

    pub fn evaluate(
        &mut self,
        fact: Fact,
        tail: bool,
        now: DateTime<Utc>,
    ) -> Result<Evaluation, Error> {
        let decision = if fact.revision.get() > 1 {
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
        Ok(Evaluation {
            fact,
            since: self.progress.since,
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
        if self.progress.notified {
            return Ok(Decision::Skip(Skip::AlreadyNotified));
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
        self.progress.notified = true;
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
        self.progress.notified = false;
        self.status.deadline = None;
    }
}
