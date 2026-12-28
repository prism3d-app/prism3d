//! Verify each fresh owner lease against the original, durable input scope.

use std::num::{NonZeroU32, NonZeroU64};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{Error, Evidence, Fact, FactId, Problem, Status, Trigger},
    host::devices_v1::BindingKey,
    observations::{
        capture_v1::recovery::Window,
        measurements_v1::{self as measurements, Cursor, Quality, Reading, ReplayError},
    },
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ports::{Feed, Input, Inputs, Measurements, Position};

// Bound one owner's CPU, receipt batch and page before yielding to other rules.
const PAGE: NonZeroU32 = NonZeroU32::new(64).expect("page has space for at least one reading");

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Stream {
    Records(Feed),
    // The saved rule already names the resource, binding revision and metric.
    Measurements {
        // Pre-fence documents lack evidence of continuous capture. Decode
        // them with a sentinel that cannot match any admitted window so
        // only this rule stops, without hiding other rules or receipts.
        #[serde(default)]
        window: Uuid,
        source: Uuid,
        generation: Uuid,
        device: Uuid,
        channel: Uuid,
        from: DateTime<Utc>,
        until: Option<DateTime<Utc>>,
        history: Uuid,
        timeline: Uuid,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Checkpoint {
    stream: Stream,
    position: Position,
}

pub(crate) struct Page {
    pub next: Checkpoint,
    pub facts: Vec<Fact>,
    pub more: bool,
    floor: u64,
}

fn measurement(status: Status, source: &Measurements, key: BindingKey) -> Result<Stream, Error> {
    let Window(window) = source.window;
    let tail = source.tail;
    let scope = tail.scope;
    if !key.matches(scope) {
        return Err(Problem::Missing.into());
    }
    let requirement = status
        .rule
        .required_capture(status.id)
        .ok_or(Error::Invalid)?;
    source
        .policy
        .every_reading(scope, requirement)
        .map_err(crate::readings::capture_problem)?;
    if window.is_nil() || tail.version != measurements::VERSION {
        return Err(Problem::Gap.into());
    }
    Ok(Stream::Measurements {
        window,
        source: scope.series.source.into(),
        generation: scope.series.generation.into(),
        device: scope.series.device.into(),
        channel: scope.series.channel.into(),
        from: scope.from,
        until: scope.until,
        history: tail.history.into(),
        timeline: tail.timeline.into(),
    })
}

impl Checkpoint {
    // Replay at most one complete page for a new, disposable simulation.
    // Never use this boundary for enablement or worker recovery.
    fn preview_start(mut self, floor: u64) -> Self {
        let count = match self.stream {
            Stream::Records(_) => 1,
            Stream::Measurements { .. } => u64::from(PAGE.get()),
        };
        self.position.0 = self.position.0.saturating_sub(count).max(floor);
        self
    }

    fn verify(self, current: Self) -> Result<(), Error> {
        if current.stream != self.stream || current.position.0 < self.position.0 {
            return Err(Problem::Gap.into());
        }
        Ok(())
    }
}

impl Inputs {
    fn condition_boundary(&self, status: Status) -> Result<Option<Checkpoint>, Error> {
        match (status.rule.condition, self.condition.as_deref()) {
            (None, None) => Ok(None),
            (Some(test), Some(source)) => Ok(Some(Checkpoint {
                stream: measurement(status, source, BindingKey::condition(test))?,
                position: Position(source.tail.position),
            })),
            _ => Err(Problem::Missing.into()),
        }
    }

    pub(crate) async fn enable(
        &self,
        status: Status,
    ) -> Result<(Checkpoint, Option<Checkpoint>), Error> {
        let (tail, condition) = self.boundaries(status).await?;
        Ok((tail.next, condition))
    }

    pub(crate) async fn preview(
        &self,
        status: Status,
    ) -> Result<(Checkpoint, Option<Checkpoint>), Error> {
        let (tail, condition) = self.boundaries(status).await?;
        Ok((tail.next.preview_start(tail.floor), condition))
    }

    async fn boundaries(&self, status: Status) -> Result<(Page, Option<Checkpoint>), Error> {
        // Even an empty registration must verify its recovery grants.
        let trigger = self.trigger.boundary(status)?;
        let tail = self.trigger.page(status, trigger).await?;
        if tail.next != trigger || tail.more {
            return Err(Problem::Gap.into());
        }
        let condition = self.condition_boundary(status)?;
        if let (Some(source), Some(end)) = (&self.condition, condition) {
            source.replay(end).await?;
        }
        Ok((tail, condition))
    }

    pub(crate) fn verify_condition(
        &self,
        status: Status,
        saved: Option<Checkpoint>,
    ) -> Result<(), Error> {
        match (saved, self.condition_boundary(status)?) {
            (None, None) => Ok(()),
            (Some(previous), Some(current)) => previous.verify(current),
            _ => Err(Problem::Gap.into()),
        }
    }
}

impl Input {
    fn boundary(&self, status: Status) -> Result<Checkpoint, Error> {
        match self {
            Self::Records { feed, tail, .. } => {
                if matches!(status.rule.trigger, Trigger::Reading { .. }) {
                    return Err(Problem::Missing.into());
                }
                Ok(Checkpoint {
                    stream: Stream::Records(*feed),
                    position: *tail,
                })
            }
            Self::Measurements(source) => Ok(Checkpoint {
                stream: measurement(
                    status,
                    source,
                    BindingKey::reading(status.rule.trigger).ok_or(Problem::Missing)?,
                )?,
                position: Position(source.tail.position),
            }),
        }
    }

    pub(crate) async fn page(&self, status: Status, mut after: Checkpoint) -> Result<Page, Error> {
        let current = self.boundary(status)?;
        after.verify(current)?;
        match self {
            Self::Records { port, .. } => {
                let mut facts = Vec::new();
                if let Some((position, fact)) = port.next(after.position).await? {
                    after.position = after
                        .position
                        .advance(position, status.rule.trigger, fact)?;
                    facts.push(fact);
                } else if current.position != after.position {
                    return Err(Problem::Gap.into());
                }
                Ok(Page {
                    next: after,
                    facts,
                    more: false,
                    floor: 0,
                })
            }
            Self::Measurements(source) => source.replay(after).await,
        }
    }
}

impl Measurements {
    pub(crate) async fn at(
        &self,
        checkpoint: &mut Checkpoint,
        time: DateTime<Utc>,
        max_age: chrono::TimeDelta,
    ) -> Result<Option<measurements::Observation>, Error> {
        let cursor = Cursor {
            position: checkpoint.position.0,
            ..self.tail
        };
        let point = self
            .reader
            .as_of(&self.grant, cursor, time)
            .await
            .map_err(replay_problem)?;
        let scope = self.tail.scope;
        if point.tail != self.tail
            || point.latest.is_some_and(|sample| {
                sample.series != scope.series
                    || !scope.contains(sample.observed_at)
                    || sample.observed_at > time
            })
        {
            return Err(Problem::Gap.into());
        }
        // Never use a previous sampler's evidence. If the complete freshness
        // interval is covered, its absence here is known, not a capture gap.
        let latest = match point.latest {
            Some(sample) if sample.observed_at < point.covered_from => {
                if time - point.covered_from < max_age {
                    return Err(Problem::Gap.into());
                }
                None
            }
            candidate => candidate,
        };
        checkpoint.position = Position(point.tail.position);
        Ok(latest)
    }

    async fn replay(&self, mut after: Checkpoint) -> Result<Page, Error> {
        let cursor = Cursor {
            position: after.position.0,
            ..self.tail
        };
        let page = self
            .reader
            .catch_up(&self.grant, Some(cursor), PAGE)
            .await
            .map_err(replay_problem)?;
        // ReplayPage already guarantees internal contiguity. Also verify
        // that this page answers *our* cursor and covers the admitted tail.
        let expected = cursor
            .position
            .checked_add(u64::try_from(page.inputs().len()).expect("bounded page fits u64"))
            .ok_or(Problem::Gap)?;
        if page.next()
            != (Cursor {
                position: expected,
                ..cursor
            })
            || (!page.more() && expected < self.tail.position)
        {
            return Err(Problem::Gap.into());
        }
        after.position = Position(expected);
        let facts = page
            .inputs()
            .iter()
            .map(|input| fact(input.observation))
            .collect();
        Ok(Page {
            next: after,
            facts,
            more: page.more(),
            floor: page.floor(),
        })
    }
}

pub(crate) fn fact(observation: measurements::Observation) -> Fact {
    let evidence = match observation.reading {
        Reading::Available {
            value,
            quality: Quality::Measured,
            ..
        } => Evidence::Measured(value.get()),
        Reading::Available {
            quality: Quality::Estimated,
            ..
        }
        | Reading::Unavailable => Evidence::Unknown,
    };
    Fact {
        id: FactId(observation.id.into()),
        revision: NonZeroU64::MIN,
        at: observation.observed_at,
        evidence,
    }
}

pub(crate) fn replay_problem(error: ReplayError) -> Problem {
    match error {
        ReplayError::Read(measurements::ReadError::Forbidden) => Problem::Revoked,
        ReplayError::Read(measurements::ReadError::Absent) => Problem::Missing,
        ReplayError::Read(
            measurements::ReadError::Unavailable | measurements::ReadError::PointBudget,
        ) => Problem::Unavailable,
        ReplayError::DifferentHistory
        | ReplayError::WrongScope
        | ReplayError::Gap
        | ReplayError::Expired
        | ReplayError::Ahead
        | ReplayError::CursorVersion(_)
        | ReplayError::InputVersion(_) => Problem::Gap,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use measurements::ReadError;

    #[test]
    fn replay_failures_distinguish_transient_loss_from_invalid_history_and_missing_ports() {
        assert_eq!(replay_problem(ReplayError::Expired), Problem::Gap);
        assert_eq!(
            replay_problem(ReplayError::Read(ReadError::Absent)),
            Problem::Missing
        );
        assert_eq!(
            replay_problem(ReplayError::Read(ReadError::Unavailable)),
            Problem::Unavailable
        );
    }
}
