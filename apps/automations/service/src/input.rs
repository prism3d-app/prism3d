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

use crate::ports::{Feed, Input, Measurements, Position};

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
}

fn measurement(status: Status, source: &Measurements) -> Result<Stream, Error> {
    let Window(window) = source.window;
    let tail = source.tail;
    let scope = tail.scope;
    if !BindingKey::reading(status.rule.trigger).is_some_and(|key| key.matches(scope)) {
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

impl Input {
    pub(crate) fn boundary(&self, status: Status) -> Result<Checkpoint, Error> {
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
                stream: measurement(status, source)?,
                position: Position(source.tail.position),
            }),
        }
    }

    pub(crate) async fn page(&self, status: Status, mut after: Checkpoint) -> Result<Page, Error> {
        let current = self.boundary(status)?;
        if current.stream != after.stream || current.position.0 < after.position.0 {
            return Err(Problem::Gap.into());
        }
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
                })
            }
            Self::Measurements(source) => source.replay(after).await,
        }
    }
}

impl Measurements {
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
        })
    }
}

fn fact(observation: measurements::Observation) -> Fact {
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
