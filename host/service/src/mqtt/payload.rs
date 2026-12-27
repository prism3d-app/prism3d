//! Timestamped JSON objects from configured measurement and availability topics.

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::{Capability, DeviceError, Evidence},
    observations::measurements_v1::{Finite, Quality, Reading, Unit},
};
use serde::{Deserialize, de::DeserializeOwned};

// Both topics carry one small observation, never a batch or a device document.
const MAX_PAYLOAD_BYTES: usize = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Measurement {
    observed_at: String,
    #[serde(deserialize_with = "number")]
    value: f64,
    unit: String,
}

// A real zero (including -0.0) is valid telemetry. Don't let a nonzero
// significand that underflows f64 silently become a zero observation.
fn number<'de, D: serde::Deserializer<'de>>(input: D) -> Result<f64, D::Error> {
    use serde::de::Error;
    let token = <&serde_json::value::RawValue>::deserialize(input)?.get();
    let value: f64 = serde_json::from_str(token).map_err(D::Error::custom)?;
    if value == 0.0 {
        let digits = token.split(['e', 'E']).next().unwrap_or_default();
        if digits.bytes().any(|b| matches!(b, b'1'..=b'9')) {
            return Err(D::Error::custom("measurement underflow"));
        }
        return Ok(0.0);
    }
    Ok(value)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Availability {
    observed_at: String,
    online: bool,
}

fn envelope<T: DeserializeOwned>(payload: &[u8]) -> Result<T, DeviceError> {
    // Serde also accepts a positional array for a struct. Require named fields.
    if payload.len() > MAX_PAYLOAD_BYTES || !payload.trim_ascii_start().starts_with(b"{") {
        return Err(DeviceError::InvalidReading);
    }
    serde_json::from_slice(payload).or(Err(DeviceError::InvalidReading))
}

fn observed_at(text: &str, now: DateTime<Utc>) -> Result<DateTime<Utc>, DeviceError> {
    // Require explicit UTC, not RFC 3339's unknown local offset (-00:00).
    let timestamp = text
        .strip_suffix(['Z', 'z'])
        .or_else(|| text.strip_suffix("+00:00"))
        .ok_or(DeviceError::InvalidReading)?;
    // Chrono also accepts a space separator and truncates sub-nanosecond
    // digits, which could turn a future observation into one equal to now.
    if !timestamp.contains(['T', 't'])
        || timestamp
            .split_once('.')
            .is_some_and(|(_, fraction)| fraction.trim_end_matches('0').len() > 9)
    {
        return Err(DeviceError::InvalidReading);
    }
    let at = DateTime::parse_from_rfc3339(text)
        .or(Err(DeviceError::InvalidReading))?
        .to_utc();
    (at <= now).then_some(at).ok_or(DeviceError::InvalidReading)
}

/// Decode one measurement in the channel's canonical unit.
///
/// # Errors
/// Rejects switches, malformed or future observations and invalid measurements.
pub(super) fn measurement(
    kind: Capability,
    payload: &[u8],
    now: DateTime<Utc>,
) -> Result<(DateTime<Utc>, Evidence), DeviceError> {
    let unit = match kind {
        Capability::Temperature => Unit::Celsius,
        Capability::RelativeHumidity => Unit::Percent,
        Capability::Power => Unit::Watts,
        Capability::Energy => Unit::KilowattHours,
        Capability::Switch => return Err(DeviceError::Unsupported),
    };
    let packet: Measurement = envelope(payload)?;
    let at = observed_at(&packet.observed_at, now)?;
    let reading = Reading::Available {
        value: normalize(unit, &packet.unit, packet.value)?,
        target: None,
        quality: Quality::Measured,
    };
    Ok((at, Evidence::Measurement { unit, reading }))
}

fn normalize(unit: Unit, source: &str, value: f64) -> Result<Finite, DeviceError> {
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

/// Decode the device's explicit online or offline report.
///
/// # Errors
/// Rejects malformed or future reports.
pub(super) fn availability(
    payload: &[u8],
    now: DateTime<Utc>,
) -> Result<(DateTime<Utc>, bool), DeviceError> {
    let packet: Availability = envelope(payload)?;
    Ok((observed_at(&packet.observed_at, now)?, packet.online))
}

#[cfg(test)]
mod tests {
    use super::*;
    use Capability::{Energy, Power, RelativeHumidity, Switch, Temperature};

    const NOW: DateTime<Utc> = DateTime::UNIX_EPOCH;

    fn packet(value: &str, unit: &str) -> String {
        format!(r#"{{"observed_at":"1970-01-01T00:00:00Z","value":{value},"unit":"{unit}"}}"#)
    }

    fn measured(unit: Unit, value: f64) -> Evidence {
        Evidence::Measurement {
            unit,
            reading: Reading::Available {
                value: Finite::new(value).unwrap(),
                target: None,
                quality: Quality::Measured,
            },
        }
    }

    #[test]
    fn normalizes_each_supported_unit_as_a_measured_value() {
        for (kind, value, source, unit, expected) in [
            (Temperature, "-273.15", "°C", Unit::Celsius, -273.15),
            (Temperature, "68", "°F", Unit::Celsius, 20.0),
            (Temperature, "-459.67", "°F", Unit::Celsius, -273.15),
            (Temperature, "0", "K", Unit::Celsius, -273.15),
            (Temperature, "-0", "K", Unit::Celsius, -273.15),
            (RelativeHumidity, "-0.0", "%", Unit::Percent, 0.0),
            (Energy, "-0.00E-99", "Wh", Unit::KilowattHours, 0.0),
            (Power, "-0.0", "W", Unit::Watts, 0.0),
            (RelativeHumidity, "0", "%", Unit::Percent, 0.0),
            (RelativeHumidity, "100", "%", Unit::Percent, 100.0),
            (Power, "42.0", "W", Unit::Watts, 42.0),
            (Power, "0.25", "kW", Unit::Watts, 250.0),
            (Power, "50", "mW", Unit::Watts, 0.05),
            (Energy, "0", "kWh", Unit::KilowattHours, 0.0),
            (Energy, "750", "Wh", Unit::KilowattHours, 0.75),
            (Energy, "1.5", "MWh", Unit::KilowattHours, 1500.0),
        ] {
            assert_eq!(
                measurement(kind, packet(value, source).as_bytes(), NOW),
                Ok((NOW, measured(unit, expected))),
                "{value} {source}"
            );
        }
    }

    #[test]
    fn refuses_impossible_values_overflow_and_wrong_units() {
        for (kind, value, unit) in [
            (Temperature, "-273.16", "°C"),
            (Temperature, "-459.68", "°F"),
            (Temperature, "-1e-20", "K"),
            (RelativeHumidity, "-0.1", "%"),
            (RelativeHumidity, "100.1", "%"),
            (Power, "-0.01", "W"),
            (Energy, "-1", "Wh"),
            (Energy, "-1e-999", "kWh"),
            (Power, "1e-999", "W"),
            (Power, "5e-324", "mW"),
            (Power, "1e308", "kW"),
            (Energy, "1e309", "kWh"),
            (Power, "NaN", "W"),
            (Energy, "Infinity", "MWh"),
            (Temperature, "22", "C"),
            (RelativeHumidity, "50", "percent"),
            (Power, "42", "Wh"),
            (Energy, "42", "mWh"),
        ] {
            assert_eq!(
                measurement(kind, packet(value, unit).as_bytes(), NOW),
                Err(DeviceError::InvalidReading),
                "{value} {unit}"
            );
        }
        assert_eq!(
            measurement(Switch, packet("1", "W").as_bytes(), NOW),
            Err(DeviceError::Unsupported)
        );
    }

    #[test]
    fn preserves_the_observation_time_on_both_topics() {
        let at = DateTime::from_timestamp_millis(-500).unwrap();
        let watts = br#"{"observed_at":"1969-12-31T23:59:59.5Z","value":0,"unit":"W"}"#;
        assert_eq!(
            measurement(Power, watts, NOW),
            Ok((at, measured(Unit::Watts, 0.0)))
        );
        let offline = br#"{"online":false,"observed_at":"1969-12-31T23:59:59.5+00:00"}"#;
        assert_eq!(availability(offline, NOW), Ok((at, false)));
    }

    #[test]
    fn both_topics_require_an_explicit_utc_time_no_later_than_now() {
        for text in [
            "not a timestamp",
            "1970-01-01T00:00:00",
            "1970-01-01T00:00:00+01:00",
            "1970-01-01T00:00:00.000000001Z",
            "1970-01-01T00:00:00.0000000001Z",
            "1970-01-01T00:00:00-00:00",
            "1970-01-01 00:00:00Z",
        ] {
            let watts = format!(r#"{{"observed_at":"{text}","value":1,"unit":"W"}}"#);
            let status = format!(r#"{{"observed_at":"{text}","online":true}}"#);
            assert_eq!(
                measurement(Power, watts.as_bytes(), NOW),
                Err(DeviceError::InvalidReading),
                "{text}"
            );
            assert_eq!(
                availability(status.as_bytes(), NOW),
                Err(DeviceError::InvalidReading),
                "{text}"
            );
        }
    }

    #[test]
    fn measurements_require_one_object_with_exactly_the_named_fields() {
        for payload in [
            r#"["1970-01-01T00:00:00Z",1,"W"]"#,
            r#"{"value":1,"unit":"W"}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":1}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":"1","unit":"W"}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":1,"unit":"W","online":true}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":1,"unit":"W","value":2}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":1,"unit":"W","\u0075nit":"W"}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","value":1,"unit":"W"}{}"#,
        ] {
            assert_eq!(
                measurement(Power, payload.as_bytes(), NOW),
                Err(DeviceError::InvalidReading),
                "{payload}"
            );
        }
    }

    #[test]
    fn availability_requires_only_a_timestamp_and_a_boolean() {
        for payload in [
            r#"["1970-01-01T00:00:00Z",true]"#,
            r#"{"online":false}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z"}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","online":1}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","online":false,"online":true}"#,
            r#"{"observed_at":"1970-01-01T00:00:00Z","online":true,"unit":"W"}"#,
        ] {
            assert_eq!(
                availability(payload.as_bytes(), NOW),
                Err(DeviceError::InvalidReading),
                "{payload}"
            );
        }
    }

    #[test]
    fn the_4096_byte_limit_includes_json_whitespace_on_both_topics() {
        let mut watts = packet("1", "W").into_bytes();
        let mut status = br#"{"observed_at":"1970-01-01T00:00:00Z","online":true}"#.to_vec();
        watts.resize(4096, b' ');
        status.resize(4096, b' ');
        assert_eq!(
            measurement(Power, &watts, NOW),
            Ok((NOW, measured(Unit::Watts, 1.0)))
        );
        assert_eq!(availability(&status, NOW), Ok((NOW, true)));
        watts.push(b' ');
        status.push(b' ');
        assert_eq!(
            measurement(Power, &watts, NOW),
            Err(DeviceError::InvalidReading)
        );
        assert_eq!(availability(&status, NOW), Err(DeviceError::InvalidReading));
    }
}
