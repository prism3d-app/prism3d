//! Normalize a fresh printer report without using a browser label as a sensor ID.

use std::collections::HashMap;

use prism3d_contracts::observations::{
    capture_v1::Phase,
    measurements_v1::{Capability, ChannelId, Finite, Quality, Reading},
};

use crate::printers::status::{PrinterStatus, Readings, channel};

/// Capture state only. Missing evidence is neither idle nor permission to act.
pub(super) fn phase(status: &PrinterStatus) -> Option<Phase> {
    let details = status.readings.as_ref().map(|readings| &readings.details);
    if status.state == "unavailable" || details.is_some_and(|details| details.job_state_fallback) {
        return None;
    }
    let preparing = details.is_some_and(|details| {
        details.preparing.is_some() && details.layer.is_none_or(|layer| layer == 0)
    });
    match status.job_state.as_deref()? {
        "printing" if preparing => Some(Phase::Preparation),
        "printing" => Some(Phase::Print),
        "paused" => Some(Phase::Pause),
        "error" => Some(Phase::Fault),
        "cooldown" => Some(Phase::Cooldown),
        "standby" | "complete" | "cancelled" => Some(Phase::Idle),
        _ => None,
    }
}

pub(super) struct Measurement {
    pub key: String,
    pub capability: Capability,
    pub channel: ChannelId,
    pub reading: Reading,
}

fn measured(value: f64, target: Option<f64>) -> Option<Reading> {
    Some(Reading::Available {
        value: Finite::new(value)?,
        target: match target {
            Some(target) => Some(Finite::new(target)?),
            None => None,
        },
        quality: Quality::Measured,
    })
}

pub(super) fn measurements(readings: &Readings) -> Vec<Measurement> {
    let mut result = Vec::new();
    result.extend(readings.toolheads.iter().filter_map(|head| {
        Some(Measurement {
            key: head.label.clone(),
            capability: Capability::Temperature,
            channel: head.channel?,
            reading: measured(head.temperature?, head.target)?,
        })
    }));
    // The active nozzle duplicates one of the independently reported heads.
    let fallback = readings.nozzle.filter(|_| readings.toolheads.is_empty());
    for (key, value, target) in [
        ("nozzle", fallback, None),
        ("bed", readings.bed, readings.bed_target),
        ("chamber", readings.chamber, readings.chamber_target),
    ] {
        if let Some(reading) = value.and_then(|value| measured(value, target)) {
            result.push(Measurement {
                key: key.to_owned(),
                capability: Capability::Temperature,
                channel: channel(key),
                reading,
            });
        }
    }
    result.extend(readings.details.fans.iter().filter_map(|fan| {
        if !(0.0..=100.0).contains(&fan.percent) {
            return None;
        }
        Some(Measurement {
            key: format!("fan:{}", fan.label),
            capability: Capability::FanSpeed,
            channel: fan.channel?,
            reading: measured(fan.percent, None)?,
        })
    }));
    result
}

/// Project onto the existing graph keys. A key must select exactly one
/// channel and a channel cannot contribute twice to the same poll.
pub(super) fn sample(status: &PrinterStatus) -> Vec<super::Reading> {
    let Some(readings) = &status.readings else {
        return Vec::new();
    };
    if status.state == "unavailable" {
        return Vec::new();
    }
    let inputs = measurements(readings);
    let mut keys = HashMap::new();
    let mut channels = HashMap::new();
    for input in &inputs {
        *keys.entry(&input.key).or_insert(0_usize) += 1;
        *channels
            .entry((input.capability, input.channel))
            .or_insert(0_usize) += 1;
    }
    inputs
        .iter()
        .filter_map(|input| {
            if keys.get(&input.key) != Some(&1)
                || channels.get(&(input.capability, input.channel)) != Some(&1)
            {
                return None;
            }
            let Reading::Available { value, target, .. } = input.reading else {
                return None;
            };
            Some((input.key.clone(), value.get(), target.map(Finite::get)))
        })
        .collect()
}
