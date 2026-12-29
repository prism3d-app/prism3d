use std::str::FromStr;

use chrono::{Datelike, Days, Months, NaiveDate};
use serde::{Deserialize, Serialize, Serializer};

use crate::error::{ApiError, ApiResult};
use crate::numbers;

const MAX_CALENDAR_INTERVAL: i32 = 999;
const MAX_HOUR_INTERVAL: i32 = 9999;
const SECONDS_PER_HOUR: i64 = 3600;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(in crate::printers::maintenance) enum Unit {
    Days,
    Weeks,
    Months,
    Years,
}

impl Unit {
    pub(in crate::printers::maintenance) fn name(self) -> &'static str {
        match self {
            Self::Days => "days",
            Self::Weeks => "weeks",
            Self::Months => "months",
            Self::Years => "years",
        }
    }

    fn after(self, baseline: NaiveDate, count: Count) -> Option<NaiveDate> {
        let whole = u32::try_from(count.whole).ok()?;
        let date = match self {
            Self::Days => {
                baseline.checked_add_days(Days::new(u64::from(whole) + u64::from(count.half)))
            }
            Self::Weeks => baseline.checked_add_days(Days::new(
                u64::from(whole) * 7 + if count.half { 4 } else { 0 },
            )),
            Self::Months => after_months(baseline, whole, count.half),
            Self::Years => baseline.checked_add_months(Months::new(
                whole
                    .checked_mul(12)?
                    .checked_add(if count.half { 6 } else { 0 })?,
            )),
        };
        date.filter(|date| date.year() <= 9999)
    }
}

fn after_months(from: NaiveDate, whole: u32, half: bool) -> Option<NaiveDate> {
    let date = from.checked_add_months(Months::new(whole))?;
    if !half {
        return Some(date);
    }
    // Use the midpoint between the two clamped calendar dates, rounded up
    // to a UTC day so an interval never becomes due before its midpoint.
    let following = from.checked_add_months(Months::new(whole.checked_add(1)?))?;
    let days = u64::try_from((following - date).num_days()).ok()?;
    date.checked_add_days(Days::new(days.div_ceil(2)))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::printers::maintenance) struct Count {
    pub(super) whole: i32,
    pub(super) half: bool,
}

impl Count {
    pub(in crate::printers::maintenance) fn midpoint(min: i32, max: i32) -> Self {
        let whole = i32::midpoint(min, max);
        let half = min % 2 != max % 2;
        Self { whole, half }
    }

    fn parse(value: f64, max: i32) -> Option<Self> {
        if !(1.0..=f64::from(max)).contains(&value) || !matches!(value.fract(), 0.0 | 0.5) {
            return None;
        }
        Some(Self {
            whole: numbers::truncated(value)?,
            half: value.fract() == 0.5,
        })
    }

    fn seconds(self) -> i64 {
        i64::from(self.whole) * SECONDS_PER_HOUR + if self.half { SECONDS_PER_HOUR / 2 } else { 0 }
    }
}

impl Serialize for Count {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.half {
            serializer.serialize_f64(f64::from(self.whole) + 0.5)
        } else {
            serializer.serialize_i32(self.whole)
        }
    }
}

impl FromStr for Unit {
    type Err = std::io::Error;

    fn from_str(unit: &str) -> Result<Self, Self::Err> {
        match unit {
            "days" => Ok(Self::Days),
            "weeks" => Ok(Self::Weeks),
            "months" => Ok(Self::Months),
            "years" => Ok(Self::Years),
            _ => Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unknown calendar interval",
            )),
        }
    }
}

pub(super) fn validate(
    count: Option<f64>,
    unit: Option<Unit>,
    hours: Option<f64>,
) -> ApiResult<(Option<Count>, Option<Count>)> {
    let calendar = match (count, unit, hours) {
        (None, None, Some(_)) => None,
        (Some(count), Some(_), _) => {
            Some(Count::parse(count, MAX_CALENDAR_INTERVAL).ok_or(calendar_error())?)
        }
        _ => return Err(calendar_error()),
    };
    let hours = hours
        .map(|hours| {
            Count::parse(hours, MAX_HOUR_INTERVAL).ok_or(ApiError::CodedRefusal {
                code: "maintenance_hours_interval",
                reason: "Enter a print-hour interval from 1 to 9999 in whole or half hours.",
            })
        })
        .transpose()?;
    Ok((calendar, hours))
}

fn calendar_error() -> ApiError {
    ApiError::CodedRefusal {
        code: "maintenance_interval",
        reason: "Enter a calendar interval from 1 to 999 in whole or half units, or use print hours.",
    }
}

pub(super) fn date(
    unit: Option<&str>,
    count: Option<Count>,
    from: NaiveDate,
) -> sqlx::Result<Option<NaiveDate>> {
    let unit = unit
        .map(str::parse::<Unit>)
        .transpose()
        .map_err(sqlx::Error::decode)?;
    Ok(unit
        .zip(count)
        .and_then(|(unit, count)| unit.after(from, count)))
}

// Only measured advancement counts. A change to the displayed meter affects
// the displayed target, not how much work remains.
pub(super) fn seconds_remaining(
    hours: Option<Count>,
    baseline: Option<i64>,
    progress: Option<i64>,
) -> Option<i64> {
    let required = hours?.seconds();
    let printed = progress?.checked_sub(baseline?)?.max(0);
    Some(required - printed)
}

pub(super) fn print_target(total: Option<i64>, remaining: Option<i64>) -> Option<i64> {
    Some(total?.checked_add(remaining?)?.max(0))
}

pub(super) fn due(
    today: NaiveDate,
    date: Option<NaiveDate>,
    seconds_remaining: Option<i64>,
) -> bool {
    date.is_some_and(|date| date <= today) || seconds_remaining.is_some_and(|seconds| seconds <= 0)
}

#[cfg(test)]
mod tests {
    use super::{Count, Unit, date, due, print_target, seconds_remaining, validate};

    fn whole(count: i32) -> Option<Count> {
        Some(Count {
            whole: count,
            half: false,
        })
    }

    #[test]
    fn calendar_intervals_use_days_and_clamp_to_the_last_day_of_the_target_month() {
        for (unit, count, baseline, expected) in [
            ("days", 1, "2024-02-28", "2024-02-29"),
            ("weeks", 1, "2024-02-26", "2024-03-04"),
            ("months", 1, "2024-01-31", "2024-02-29"),
            ("months", 1, "2025-01-31", "2025-02-28"),
            ("months", 2, "2024-01-31", "2024-03-31"),
            ("years", 1, "2024-02-29", "2025-02-28"),
        ] {
            assert_eq!(
                date(Some(unit), whole(count), baseline.parse().unwrap()).unwrap(),
                Some(expected.parse().unwrap())
            );
        }
    }

    #[test]
    fn a_schedule_needs_at_least_one_valid_trigger() {
        assert!(validate(None, None, None).is_err());
        assert!(validate(Some(1.0), None, Some(1.0)).is_err());
        assert!(validate(None, Some(Unit::Days), Some(1.0)).is_err());
        assert!(validate(Some(0.0), Some(Unit::Days), None).is_err());
        assert!(validate(None, None, Some(10_000.0)).is_err());
        assert!(validate(None, None, Some(1.25)).is_err());
        assert!(validate(None, None, Some(1.0)).is_ok());
        assert!(validate(Some(1.5), Some(Unit::Days), Some(1.5)).is_ok());
    }

    #[test]
    fn fractional_midpoints_use_whole_calendar_days_and_exact_print_seconds() {
        let midpoint = Some(Count::midpoint(3, 6));
        let from = "2024-01-31".parse().unwrap();
        for (unit, expected) in [
            ("days", "2024-02-05"),
            ("weeks", "2024-03-03"),
            ("months", "2024-06-15"),
            ("years", "2028-07-31"),
        ] {
            assert_eq!(
                date(Some(unit), midpoint, from).unwrap(),
                Some(expected.parse().unwrap())
            );
        }
        assert_eq!(seconds_remaining(midpoint, Some(0), Some(0)), Some(16_200));
    }

    #[test]
    fn whichever_trigger_is_reached_first_is_due() {
        let today = "2026-12-29".parse().unwrap();
        let tomorrow = Some("2026-12-30".parse().unwrap());
        assert!(due(today, Some(today), None));
        assert!(due(today, tomorrow, Some(0)));
        assert!(!due(today, tomorrow, Some(1)));
        assert!(!due(today, None, None));
    }

    #[test]
    fn meter_corrections_move_the_target_but_not_the_remaining_hours() {
        let remaining = seconds_remaining(whole(2), Some(1_800), Some(5_400));
        assert_eq!(remaining, Some(3_600));
        assert_eq!(print_target(Some(7_200), remaining), Some(10_800));
        assert_eq!(print_target(Some(32_400), remaining), Some(36_000));
        assert_eq!(seconds_remaining(whole(2), None, Some(5_400)), None);
        assert_eq!(
            seconds_remaining(whole(2), Some(1_800), Some(9_001)),
            Some(-1)
        );
        assert_eq!(print_target(Some(0), Some(-1)), Some(0));
    }
}
