use std::str::FromStr;

use chrono::{Datelike, Days, Months, NaiveDate};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};

const MAX_CALENDAR_INTERVAL: i32 = 999;
const MAX_HOUR_INTERVAL: i32 = 9999;
const SECONDS_PER_HOUR: i64 = 3600;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Unit {
    Days,
    Weeks,
    Months,
    Years,
}

impl Unit {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Days => "days",
            Self::Weeks => "weeks",
            Self::Months => "months",
            Self::Years => "years",
        }
    }

    fn after(self, baseline: NaiveDate, count: i32) -> Option<NaiveDate> {
        let count = u32::try_from(count).ok()?;
        match self {
            Self::Days => baseline.checked_add_days(Days::new(count.into())),
            Self::Weeks => baseline.checked_add_days(Days::new(u64::from(count) * 7)),
            Self::Months => baseline.checked_add_months(Months::new(count)),
            Self::Years => baseline.checked_add_months(Months::new(count.checked_mul(12)?)),
        }
        .filter(|date| date.year() <= 9999)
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
    count: Option<i32>,
    unit: Option<Unit>,
    hours: Option<i32>,
) -> ApiResult<()> {
    match (count, unit, hours) {
        (Some(count), Some(_), _) if (1..=MAX_CALENDAR_INTERVAL).contains(&count) => (),
        (None, None, Some(_)) => (),
        _ => {
            return Err(ApiError::CodedRefusal {
                code: "maintenance_interval",
                reason: "Enter a whole calendar interval from 1 to 999, or use print hours.",
            });
        }
    }
    if hours.is_some_and(|hours| !(1..=MAX_HOUR_INTERVAL).contains(&hours)) {
        return Err(ApiError::CodedRefusal {
            code: "maintenance_hours_interval",
            reason: "Enter a whole print-hour interval from 1 to 9999.",
        });
    }
    Ok(())
}

pub(super) fn date(
    unit: Option<&str>,
    count: Option<i32>,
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
    hours: Option<i32>,
    baseline: Option<i64>,
    progress: Option<i64>,
) -> Option<i64> {
    let required = i64::from(hours?) * SECONDS_PER_HOUR;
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
    use super::{Unit, date, due, print_target, seconds_remaining, validate};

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
                date(Some(unit), Some(count), baseline.parse().unwrap()).unwrap(),
                Some(expected.parse().unwrap())
            );
        }
    }

    #[test]
    fn a_schedule_needs_at_least_one_valid_trigger() {
        assert!(validate(None, None, None).is_err());
        assert!(validate(Some(1), None, Some(1)).is_err());
        assert!(validate(None, Some(Unit::Days), Some(1)).is_err());
        assert!(validate(Some(0), Some(Unit::Days), None).is_err());
        assert!(validate(None, None, Some(10_000)).is_err());
        assert!(validate(None, None, Some(1)).is_ok());
        assert!(validate(Some(1), Some(Unit::Days), Some(1)).is_ok());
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
        let remaining = seconds_remaining(Some(2), Some(1_800), Some(5_400));
        assert_eq!(remaining, Some(3_600));
        assert_eq!(print_target(Some(7_200), remaining), Some(10_800));
        assert_eq!(print_target(Some(32_400), remaining), Some(36_000));
        assert_eq!(seconds_remaining(Some(2), None, Some(5_400)), None);
        assert_eq!(
            seconds_remaining(Some(2), Some(1_800), Some(9_001)),
            Some(-1)
        );
        assert_eq!(print_target(Some(0), Some(-1)), Some(0));
    }
}
