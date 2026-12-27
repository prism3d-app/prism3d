//! Resolve the same choices for live inputs, Administration and graph reads.

use std::{collections::HashSet, num::NonZeroU16};

use prism3d_contracts::observations::{
    capture_v1::{
        Configuration, Device, Origin, PolicyError,
        retention::{Buffer, Change, Effective, Graph, MAX_PRE_EVENT_SECONDS, Target, Window},
    },
    measurements_v1::Series,
};

use super::Capture;
use crate::GraphPolicy;

fn graph(config: &Configuration, series: Series) -> Option<(Origin, &GraphPolicy)> {
    config
        .retention_layers(series)
        .find_map(|(origin, rule)| Some((origin, rule.graph.as_ref()?)))
}

pub(crate) fn configured(config: &Configuration, series: Series) -> Option<&GraphPolicy> {
    graph(config, series).map(|(_, policy)| policy)
}

pub(super) fn window(config: &Configuration, series: Series, limit: NonZeroU16) -> Window {
    let choice = config
        .retention_layers(series)
        .find_map(|(origin, rule)| Some((origin, rule.pre_event?)));
    match choice {
        Some((origin, bounds)) => Window { origin, bounds },
        None => Window {
            origin: Origin::Release,
            bounds: Buffer {
                seconds: NonZeroU16::new(MAX_PRE_EVENT_SECONDS)
                    .expect("the prefix ceiling is positive"),
                max_records: limit,
            },
        },
    }
}

pub(super) fn check_limit(config: &Configuration, limit: NonZeroU16) -> Result<(), PolicyError> {
    if config
        .retention
        .entries()
        .iter()
        .any(|rule| rule.pre_event.is_some_and(|b| b.max_records > limit))
    {
        return Err(PolicyError::InvalidRetention);
    }
    Ok(())
}

impl Capture {
    pub(super) fn check_targets(
        &self,
        config: &Configuration,
        active: &HashSet<Device>,
    ) -> Result<(), PolicyError> {
        let saved = &self.settings.configuration.retention;
        for rule in config.retention.entries() {
            let registered = match rule.target {
                Target::Workshop | Target::Profile(_) => true,
                Target::Device(key) => active.contains(&key.into()),
                Target::Series(key) => self.streams.contains_key(&key.into()),
            };
            if !registered && saved.get(rule.target) != Some(rule) {
                return Err(PolicyError::UnknownTarget);
            }
        }
        Ok(())
    }

    pub(crate) fn graph_policy(&self, series: Series) -> &GraphPolicy {
        configured(&self.settings.configuration, series).unwrap_or(&self.fallback)
    }

    pub(super) fn bounds(&self, config: &Configuration, series: Series) -> Effective {
        let (origin, policy) = graph(config, series).unwrap_or((Origin::Release, &self.fallback));
        Effective {
            graph: Graph {
                origin,
                policy: policy.clone(),
            },
            pre_event: window(config, series, self.buffer_limit),
        }
    }

    pub(super) fn retention_change(
        &self,
        config: &Configuration,
        series: Series,
    ) -> Option<Change> {
        let before = self.bounds(&self.settings.configuration, series);
        let after = self.bounds(config, series);
        (before != after).then_some(Change { before, after })
    }
}

pub(super) fn check_profiles(config: &Configuration) -> Result<(), PolicyError> {
    for rule in config.retention.entries() {
        if let Target::Profile(id) = rule.target
            && !config.profiles.contains_key(&id)
        {
            return Err(PolicyError::MissingProfile);
        }
    }
    Ok(())
}
