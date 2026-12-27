//! One meter (a tick is 30 seconds), one job and two 500 g spools.

use serde::{Deserialize, Serialize};
use thiserror::Error;

// Stable positions in two independent, immutable fixture histories.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    pub position: u32,
    pub fact: Fact,
}

// Exhaustive data-only vocabulary. Neither dispatch nor a capability to dispatch
// is available to the reducer, even for a job that was physically started.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Fact {
    Watts(Option<u16>),
    JobGrams(u16),
}

#[derive(Clone, Copy)]
pub(super) enum Source {
    Power,
    Job,
}

impl Record {
    pub fn source(self) -> Source {
        match self.fact {
            Fact::Watts(_) => Source::Power,
            Fact::JobGrams(_) => Source::Job,
        }
    }
}

pub(super) fn trace() -> impl Iterator<Item = Record> {
    readings().chain([CHARGE, CORRECTION])
}

pub(super) fn readings() -> impl Iterator<Item = Record> {
    (1..=614).map(|position| {
        let watts = match position {
            9 => None, // Losing telemetry while active is not standby.
            1 | 3 | 6 | 12 | 13 | 613 | 614 => Some(2),
            16..=611 if position % 3 == 0 => Some(3),
            _ => Some(180),
        };
        Record {
            position,
            fact: Fact::Watts(watts),
        }
    })
}

pub(super) const CHARGE: Record = Record {
    position: 1,
    fact: Fact::JobGrams(40),
};
pub(super) const CORRECTION: Record = Record {
    position: 2,
    fact: Fact::JobGrams(60),
};

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
enum Detector {
    #[default]
    Idle,
    Starting(u32),
    Active {
        start: u32,
        low: Option<u32>,
    },
    AwaitStandby {
        low: Option<u32>,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Session {
    start: u32,
    end: Option<u32>,
    spool_seconds: [u32; 2],
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Projection {
    power_cursor: u32,
    job_cursor: u32,
    detector: Detector,
    sessions: Vec<Session>,
    pub remaining_grams: [u16; 2],
}

#[derive(Debug, Error)]
pub(super) enum Error {
    #[error("incomplete fixture history: after {cursor}, received {record:?}")]
    Gap { cursor: u32, record: Record },
    #[error("invalid fixture usage")]
    Usage,
}

impl Projection {
    pub fn empty() -> Self {
        Self {
            power_cursor: 0,
            job_cursor: 0,
            detector: Detector::Idle,
            sessions: Vec::new(),
            remaining_grams: [500, 500],
        }
    }

    pub fn expected() -> Self {
        Self {
            power_cursor: 614,
            job_cursor: 2,
            detector: Detector::Idle,
            sessions: vec![
                Session {
                    start: 4,
                    end: None,
                    spool_seconds: [0, 0],
                },
                Session {
                    start: 14,
                    end: Some(613),
                    spool_seconds: [9000, 8970],
                },
            ],
            remaining_grams: [500, 440],
        }
    }

    pub fn cursor(&self, source: Source) -> u32 {
        match source {
            Source::Power => self.power_cursor,
            Source::Job => self.job_cursor,
        }
    }

    pub fn accept(&mut self, record: Record) -> Result<bool, Error> {
        let cursor = self.cursor(record.source());
        if record.position <= cursor {
            return Ok(false);
        }
        if record.position != cursor + 1 {
            return Err(Error::Gap { cursor, record });
        }
        match record.fact {
            Fact::Watts(watts) => {
                self.observe(record.position, watts);
                self.power_cursor = record.position;
            }
            Fact::JobGrams(grams) => {
                // Filament's corrected historical mapping moves the charge to B.
                let balance = 500_u16.checked_sub(grams).ok_or(Error::Usage)?;
                self.remaining_grams = match record.position {
                    1 => [balance, 500],
                    2 => [500, balance],
                    _ => return Err(Error::Usage),
                };
                self.job_cursor = record.position;
            }
        }
        Ok(true)
    }

    fn observe(&mut self, tick: u32, watts: Option<u16>) {
        use Detector::{Active, AwaitStandby, Idle, Starting};
        // Require two consecutive samples at >= 50 W or <= 5 W.
        let high = watts.is_some_and(|w| w >= 50);
        let standby = watts.is_some_and(|w| w <= 5);
        self.detector = match self.detector {
            Idle if high => Starting(tick),
            Starting(start) if high => Active { start, low: None },
            Idle | Starting(_) => Idle,
            Active { start, .. } if watts.is_none() => {
                self.sessions.push(Session {
                    start,
                    end: None,
                    spool_seconds: [0, 0],
                });
                AwaitStandby { low: None }
            }
            Active {
                start,
                low: Some(end),
            } if standby => {
                // A leaves and B arrives at tick 314; only credit confirmed intervals.
                let split = 314_u32.clamp(start, end);
                self.sessions.push(Session {
                    start,
                    end: Some(end),
                    spool_seconds: [(split - start) * 30, (end - split) * 30],
                });
                Idle
            }
            Active { start, .. } => Active {
                start,
                low: standby.then_some(tick),
            },
            AwaitStandby { low: Some(_) } if standby => Idle,
            AwaitStandby { .. } => AwaitStandby {
                low: standby.then_some(tick),
            },
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outage_and_reconnect_do_not_grant_drying_credit_or_split_the_next_cycle() {
        let mut state = Projection::empty();
        for record in trace() {
            state.accept(record).unwrap();
        }
        assert_eq!(state, Projection::expected());
    }

    #[test]
    fn replay_cannot_decode_a_start_as_a_fact() {
        let start = br#"{"position":1,"fact":{"Start":1}}"#;
        let smuggled = br#"{"position":1,"fact":{"JobGrams":40},"start":true}"#;
        for input in [start.as_slice(), smuggled] {
            let error = serde_json::from_slice::<Record>(input).unwrap_err();
            assert_eq!(error.classify(), serde_json::error::Category::Data);
        }
    }
}
