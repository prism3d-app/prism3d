//! The same request and exact sample vocabulary for every print reading.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{Observation, Quality, Reading, TimeRange};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    error::{ApiError, ApiResult},
    print_archives::selection::SelectedReading,
    printers::history::bindings::print,
};

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::printers::http) struct ReadingQuery {
    pub capability: print::Reading,
    pub channel: Uuid,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
}

impl ReadingQuery {
    /// Reject an out-of-job request rather than silently clipping it.
    pub(in crate::printers::http) fn interval(
        self,
        selected: &SelectedReading,
        now: DateTime<Utc>,
    ) -> ApiResult<TimeRange> {
        let start = selected.started_at;
        let end = selected.ended_at.unwrap_or(now);
        TimeRange::new(self.from.unwrap_or(start), self.to.unwrap_or(end))
            .filter(|range| start <= range.start() && range.end() <= end)
            .ok_or(ApiError::Refused("print_interval"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::printers::http) enum Unit {
    Celsius,
    Percent,
}

impl From<print::Reading> for Unit {
    fn from(capability: print::Reading) -> Self {
        match capability {
            print::Reading::Temperature => Self::Celsius,
            print::Reading::FanSpeed => Self::Percent,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case", tag = "quality")]
pub(in crate::printers::http) enum Sample {
    Measured {
        at: DateTime<Utc>,
        value: f64,
        target: Option<f64>,
    },
    Estimated {
        at: DateTime<Utc>,
        value: f64,
        target: Option<f64>,
    },
    Unavailable {
        at: DateTime<Utc>,
    },
}

impl From<Observation> for Sample {
    fn from(row: Observation) -> Self {
        let at = row.observed_at;
        let Reading::Available {
            value,
            target,
            quality,
        } = row.reading
        else {
            return Self::Unavailable { at };
        };
        let value = value.get();
        let target = target.map(|value| value.get());
        match quality {
            Quality::Measured => Self::Measured { at, value, target },
            Quality::Estimated => Self::Estimated { at, value, target },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prism3d_contracts::observations::{
        measurements_v1::{BindingScope, Capability, Finite, Resource},
        printer_v1::series,
    };
    use serde_json::json;

    fn reading() -> SelectedReading {
        let printer = Uuid::from_u128(1).into();
        let revision = Uuid::from_u128(2).into();
        SelectedReading {
            key: "fan:Part".into(),
            scope: BindingScope {
                resource: Resource::Machine(printer),
                revision,
                series: series(
                    printer,
                    revision,
                    Capability::FanSpeed,
                    Uuid::from_u128(3).into(),
                ),
                from: DateTime::UNIX_EPOCH,
                until: None,
            },
            started_at: DateTime::from_timestamp(10, 0).unwrap(),
            ended_at: Some(DateTime::from_timestamp(20, 0).unwrap()),
        }
    }

    #[test]
    fn only_nonempty_subranges_of_the_committed_job_are_readable() {
        let selected = reading();
        let now = DateTime::from_timestamp(30, 0).unwrap();
        let query = ReadingQuery {
            capability: print::Reading::FanSpeed,
            channel: selected.scope.series.channel.into(),
            from: None,
            to: None,
        };
        let range = query.interval(&selected, now).unwrap();
        assert_eq!(range.start(), selected.started_at);
        assert_eq!(range.end(), selected.ended_at.unwrap());
        for (start, end) in [(9, 20), (10, 21), (15, 15), (17, 16)] {
            let request = ReadingQuery {
                from: DateTime::from_timestamp(start, 0),
                to: DateTime::from_timestamp(end, 0),
                ..query
            };
            assert!(matches!(
                request.interval(&selected, now),
                Err(ApiError::Refused("print_interval"))
            ));
        }
    }

    #[test]
    fn zero_estimates_and_outages_are_not_interchangeable() {
        let row = Observation {
            series: reading().scope.series,
            id: Uuid::from_u128(4).into(),
            observed_at: DateTime::from_timestamp(11, 123).unwrap(),
            reading: Reading::Unavailable,
        };
        assert_eq!(json!(Unit::from(print::Reading::FanSpeed)), "percent");
        assert_eq!(
            json!(Sample::from(row)),
            json!({
                "at":"1970-01-01T00:00:11.000000123Z","quality":"unavailable"
            })
        );
        let estimate = Observation {
            reading: Reading::Available {
                value: Finite::new(0.0).unwrap(),
                target: None,
                quality: Quality::Estimated,
            },
            ..row
        };
        assert_eq!(
            json!(Sample::from(estimate)),
            json!({
                "at":"1970-01-01T00:00:11.000000123Z","quality":"estimated","value":0.0,"target":null
            })
        );
    }
}
