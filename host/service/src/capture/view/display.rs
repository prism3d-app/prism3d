//! Only project names for bindings and dependencies in the offered snapshot.

use std::collections::HashMap;

use prism3d_contracts::observations::{
    capture_v1::{
        Channel,
        display::{Labels, unique_name},
        keys::SeriesKey,
    },
    measurements_v1::BindingScope,
};
use serde::Serialize;
use uuid::Uuid;

use super::{
    super::{Admin, Failure},
    Binding,
};

#[derive(Serialize)]
pub(in crate::capture) struct Named<T> {
    #[serde(flatten)]
    pub view: T,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub display: Vec<Reading>,
}

#[derive(Serialize)]
pub(in crate::capture) struct Reading {
    series: SeriesKey,
    device: Option<String>,
    reading: Option<String>,
    bindings: Vec<Target>,
}

#[derive(Serialize)]
struct Target {
    binding: Binding,
    name: Option<String>,
    rules: Vec<Rule>,
}

#[derive(Serialize)]
struct Rule {
    rule: Uuid,
    name: String,
}

fn target(channel: &Channel, scope: BindingScope, rows: &[Labels]) -> Option<Target> {
    let matching = rows.iter().filter(|row| row.scope == scope);
    let name = unique_name(matching.clone().filter_map(|row| row.target.as_deref()));
    let rules: Vec<_> = channel
        .rules
        .iter()
        .filter(|input| input.binding == scope)
        .filter_map(|input| {
            let rule = input.requirement.rule;
            Some(Rule {
                rule: rule.into(),
                name: unique_name(
                    matching
                        .clone()
                        .filter_map(|row| row.rules.get(&rule).map(String::as_str)),
                )?,
            })
        })
        .collect();
    (name.is_some() || !rules.is_empty()).then(|| Target {
        binding: scope.into(),
        name,
        rules,
    })
}

fn project(channel: &Channel, rows: &[Labels]) -> Option<Reading> {
    let matched = rows
        .iter()
        .filter(|row| channel.bindings.contains(&row.scope));
    let device = unique_name(matched.clone().filter_map(|row| row.device.as_deref()));
    let reading = unique_name(matched.clone().filter_map(|row| row.reading.as_deref()));
    let bindings: Vec<_> = channel
        .bindings
        .iter()
        .filter_map(|&scope| target(channel, scope, rows))
        .collect();
    (device.is_some() || reading.is_some() || !bindings.is_empty()).then(|| Reading {
        series: channel.series.into(),
        device,
        reading,
        bindings,
    })
}

pub(in crate::capture) async fn display(
    admin: &Admin,
    channels: &[Channel],
) -> Result<Vec<Reading>, Failure> {
    if channels.is_empty() {
        return Ok(vec![]);
    }
    let mut by_series: HashMap<_, Vec<Labels>> = HashMap::new();
    for directory in admin.directories.0.iter() {
        let rows = directory
            .names(&admin.caller)
            .await
            .map_err(|error| admin.gate.failure(error.into()))?;
        for row in rows {
            by_series.entry(row.scope.series).or_default().push(row);
        }
    }
    Ok(channels
        .iter()
        .filter_map(|channel| project(channel, by_series.get(&channel.series)?))
        .collect())
}
