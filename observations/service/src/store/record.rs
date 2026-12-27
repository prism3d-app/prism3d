use chrono::DateTime;
use prism3d_contracts::observations::capture_v1::Purpose;
use prism3d_contracts::observations::measurements_v1::{
    Finite, Observation, Quality, Reading, Series,
};
use sea_query::{Expr, InsertStatement, Query};
use uuid::Uuid;

use super::SAMPLES;
use crate::capture::Selection;

pub(super) const EVIDENCE: [&str; 7] = [
    "observation_id",
    "observed_seconds",
    "nanos",
    "quality",
    "value",
    "target",
    "zero_signs",
];

#[derive(sqlx::FromRow)]
pub(super) struct Record {
    observation_id: Uuid,
    observed_seconds: i64,
    nanos: i32,
    quality: String,
    value: Option<f64>,
    target: Option<f64>,
    zero_signs: Option<i32>,
}

const VALUE: i32 = 1;
const TARGET: i32 = 2;

fn sign(value: Option<f64>, bit: i32) -> i32 {
    if value.is_some_and(|n| n.to_bits() == (-0.0_f64).to_bits()) {
        bit
    } else {
        0
    }
}

impl Record {
    // Pre-schema-7 zeros are still usable for charts and replay. They
    // cannot establish a bit-exact archive through both database formats.
    pub(super) fn unknown_sign(&self) -> bool {
        self.zero_signs.is_none() && (self.value == Some(0.0) || self.target == Some(0.0))
    }

    pub(super) fn agrees_with_signs(&self, input: Observation) -> bool {
        let (value, target) = match input.reading {
            Reading::Unavailable => (None, None),
            Reading::Available { value, target, .. } => {
                (Some(value.get()), target.map(Finite::get))
            }
        };
        self.zero_signs
            .is_none_or(|stored| stored == (sign(value, VALUE) | sign(target, TARGET)))
    }

    pub(super) fn decode(self, series: Series) -> Option<Observation> {
        let observed_at =
            DateTime::from_timestamp(self.observed_seconds, self.nanos.try_into().ok()?)?;
        let finite = |n, bit| {
            if self.zero_signs.is_some_and(|signs| signs & bit != 0) {
                Finite::new(-0.0)
            } else {
                Finite::new(n)
            }
        };
        let reading = match (self.quality.as_str(), self.value, self.target) {
            ("unavailable", None, None) => Reading::Unavailable,
            (quality, Some(value), target) => Reading::Available {
                value: finite(value, VALUE)?,
                target: match target {
                    Some(target) => Some(finite(target, TARGET)?),
                    None => None,
                },
                quality: match quality {
                    "measured" => Quality::Measured,
                    "estimated" => Quality::Estimated,
                    _ => return None,
                },
            },
            _ => return None,
        };
        Some(Observation {
            series,
            id: self.observation_id.into(),
            observed_at,
            reading,
        })
    }
}

pub(super) fn insert(
    series_id: Uuid,
    position: i64,
    input: Observation,
    purposes: &Selection,
) -> InsertStatement {
    let (quality, value, target) = match input.reading {
        Reading::Unavailable => ("unavailable", None, None),
        Reading::Available {
            value,
            target,
            quality,
        } => {
            let name = match quality {
                Quality::Measured => "measured",
                Quality::Estimated => "estimated",
            };
            (name, Some(value.get()), target.map(Finite::get))
        }
    };
    Query::insert()
        .into_table(SAMPLES)
        .columns(
            ["series_id", "position"]
                .into_iter()
                .chain(EVIDENCE)
                .chain(["graph", "detector", "archive"]),
        )
        .values_panic([
            series_id.into(),
            position.into(),
            Uuid::from(input.id).into(),
            input.observed_at.timestamp().into(),
            Expr::val(i64::from(input.observed_at.timestamp_subsec_nanos())),
            quality.into(),
            value.into(),
            target.into(),
            (sign(value, VALUE) | sign(target, TARGET)).into(),
            purposes.contains(&Purpose::History).into(),
            purposes.contains(&Purpose::Detector).into(),
            purposes.contains(&Purpose::Archive).into(),
        ])
        .take()
}
