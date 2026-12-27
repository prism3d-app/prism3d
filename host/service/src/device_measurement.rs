//! Canonical measurements for direct telemetry providers.

use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::DeviceError,
    observations::measurements_v1::{Finite, Unit},
};

// Use wall time for reports, but the high-water mark for reads and local
// failures so correcting UTC cannot undo an observed gap or expiry.
pub(crate) struct Clock {
    wall: Box<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    latest: Mutex<DateTime<Utc>>,
}

pub(crate) struct Time {
    pub(crate) wall: DateTime<Utc>,
    pub(crate) now: DateTime<Utc>,
}

impl Clock {
    pub(crate) fn new(wall: impl Fn() -> DateTime<Utc> + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            wall: Box::new(wall),
            latest: Mutex::new(DateTime::<Utc>::MIN_UTC),
        })
    }

    pub(crate) fn read(&self) -> Time {
        let wall = (self.wall)();
        let mut latest = self
            .latest
            .lock()
            .expect("only UTC comparison holds the clock lock");
        *latest = wall.max(*latest);
        Time { wall, now: *latest }
    }
}

pub(crate) fn normalize(unit: Unit, source: &str, value: f64) -> Result<Finite, DeviceError> {
    let nonnegative = value >= 0.0;
    let normalized = match (unit, source) {
        (Unit::Celsius, "°C") if value >= -273.15 => value,
        (Unit::Celsius, "°F") if value >= -459.67 => (value - 32.0) / 1.8,
        (Unit::Celsius, "K") if nonnegative => value - 273.15,
        (Unit::Percent, "%") if nonnegative && value <= 100.0 => value,
        (Unit::Watts, "W") | (Unit::KilowattHours, "kWh") if nonnegative => value,
        (Unit::Watts, "kW") | (Unit::KilowattHours, "MWh") if nonnegative => value * 1000.0,
        (Unit::Watts, "mW") | (Unit::KilowattHours, "Wh") if nonnegative => value / 1000.0,
        (Unit::Celsius | Unit::Percent | Unit::Watts | Unit::KilowattHours, _) => {
            return Err(DeviceError::InvalidReading);
        }
    };
    if normalized == 0.0 && value != 0.0 && matches!(source, "mW" | "Wh") {
        return Err(DeviceError::InvalidReading);
    }
    Finite::new(normalized).ok_or(DeviceError::InvalidReading)
}
