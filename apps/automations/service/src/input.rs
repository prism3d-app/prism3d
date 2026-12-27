//! Verify each fresh owner lease against the original, durable input scope.

use std::num::{NonZeroU32, NonZeroU64};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    automations_v1::{Error, Evidence, Fact, FactId, Metric, Problem, Resource, Status, Trigger},
    observations::{
        capture_v1::{Eligibility, RuleInput},
        measurements_v1::{
            self as measurements, Capability, Cursor, Quality, Reading, ReplayError,
        },
    },
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ports::{Feed, Input, Position};

// Bound one owner's CPU, receipt batch and page before yielding to other rules.
const PAGE: NonZeroU32 = NonZeroU32::new(64).expect("page has space for at least one reading");

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Stream {
    Records(Feed),
    // The saved rule already names the resource, binding revision and metric.
    Measurements {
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

fn compatible(resource: Resource, metric: Metric, cursor: Cursor) -> bool {
    let owner = match resource {
        Resource::Printer(machine) => measurements::Resource::Machine(machine.0.into()),
        Resource::Location(place) => measurements::Resource::Place(place.0.into()),
    };
    let capability = match metric {
        Metric::Celsius => Capability::Temperature,
        Metric::HumidityPercent => Capability::RelativeHumidity,
        Metric::Watts => Capability::Power,
        Metric::KilowattHours => Capability::Energy,
    };
    owner == cursor.scope.resource && capability == cursor.scope.series.capability
}

fn measurement(status: Status, policy: RuleInput, tail: Cursor) -> Result<Stream, Error> {
    let Trigger::Reading {
        resource,
        binding,
        metric,
        ..
    } = status.rule.trigger
    else {
        return Err(Problem::Missing.into());
    };
    let scope = tail.scope;
    if !compatible(resource, metric, tail)
        || scope.revision != binding.0.into()
        || policy.binding != scope
        || Some(policy.requirement) != status.rule.required_capture(status.id)
    {
        return Err(Problem::Missing.into());
    }
    match policy.eligibility {
        Eligibility::Disabled => return Err(Problem::CaptureDisabled.into()),
        Eligibility::TooCoarse => return Err(Problem::Insufficient.into()),
        Eligibility::Sufficient => {}
    }
    if policy.interrupted || tail.version != measurements::VERSION {
        return Err(Problem::Gap.into());
    }
    Ok(Stream::Measurements {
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
                stream: measurement(status, source.policy, source.tail)?,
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
            Self::Measurements(source) => {
                let cursor = Cursor {
                    position: after.position.0,
                    ..source.tail
                };
                let page = source
                    .reader
                    .catch_up(&source.grant, Some(cursor), PAGE)
                    .await
                    .map_err(replay_problem)?;
                let next = page.next();
                if next
                    != (Cursor {
                        position: next.position,
                        ..cursor
                    })
                    || page
                        .inputs()
                        .first()
                        .is_some_and(|row| row.position.checked_sub(1) != Some(cursor.position))
                    || (page.inputs().is_empty() && next != cursor)
                    || (!page.more() && next.position < source.tail.position)
                {
                    return Err(Problem::Gap.into());
                }
                after.position = Position(next.position);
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

fn replay_problem(error: ReplayError) -> Problem {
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
