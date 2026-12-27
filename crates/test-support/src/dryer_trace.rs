//! Invented power and energy projections shared by the Observations and Filament trials.

pub struct Projection {
    pub second: i64,
    pub watts: Option<f64>,
    pub kwh: Option<f64>,
}

const DAY: i64 = 86_400;
pub const END: i64 = 90_000;
const OUTAGE: i64 = DAY + 15;
const RECONNECT: i64 = OUTAGE + 38 * 60;

/// One checkpoint, then 25 hours at 15 s except for a 38-minute outage
/// and ten minutes of 1 Hz reconnect traffic. Don't fill missed readings.
pub fn projections() -> impl Iterator<Item = Projection> {
    (0..=OUTAGE)
        .step_by(15)
        .chain(RECONNECT..RECONNECT + 600)
        .chain((RECONNECT + 600..=END).step_by(15))
        .map(|second| {
            let burst = second - RECONNECT;
            let watts = match burst {
                // Only the explicit missing watt interrupts this second run.
                111 => None,
                0..30 | 90..150 | 180..540 => Some(85.5),
                _ if second == OUTAGE => None,
                _ if (DAY - 60..=DAY).contains(&second) => Some(63.5),
                _ => Some(1.8),
            };
            Projection {
                second,
                watts,
                // A coarse counter increments at the final stop boundary.
                kwh: watts.map(|_| if burst >= 540 { 10.125 } else { 10.0 }),
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_day_of_lag_includes_both_outage_edges_and_a_reconnect_burst() {
        let last_day: Vec<_> = projections().filter(|row| row.second > 3600).collect();
        assert_eq!(last_day.len(), 6_169);
        let missing: Vec<_> = last_day
            .windows(2)
            .filter(|pair| pair[0].watts.is_none())
            .map(|pair| (pair[0].second, pair[0].kwh, pair[1].second, pair[1].watts))
            .collect();
        assert_eq!(
            missing,
            [
                (86_415, None, 88_695, Some(85.5)),
                (88_806, None, 88_807, Some(85.5))
            ]
        );
        let last = last_day.last().unwrap();
        assert_eq!(
            (last.second, last.watts, last.kwh),
            (90_000, Some(1.8), Some(10.125))
        );
    }
}
