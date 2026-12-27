//! Validate the selection against the active recorder, independently of
//! the policy catalog. Never call Storage on the poll input path.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    observations::capture_v1::{
        Configuration, PolicyError,
        archives::{Channel, Edit, Error, Overview, Rule, Target},
    },
    storage::objects_v1::policies::Catalog,
};

use super::Capture;
use crate::Observations;

/// Keep the owner's effective time out of the editable document. A profile
/// rename during a drying run must not make its opening ineligible.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SavedRule {
    pub rule: Rule,
    pub since: DateTime<Utc>,
}

impl Observations {
    /// Supply the installation's approved new-archive placements before
    /// opening a recorder. Without this port no selection can be approved.
    #[must_use]
    pub fn with_archive_policies(mut self, catalog: Arc<dyn Catalog>) -> Self {
        self.catalog = Some(catalog);
        self
    }
}

pub(crate) fn validate<'a>(
    config: &Configuration,
    rules: impl IntoIterator<Item = &'a Rule>,
) -> Result<(), PolicyError> {
    let mut targets = HashSet::new();
    for rule in rules {
        rule.validate()?;
        if !targets.insert(rule.target) {
            return Err(PolicyError::UnknownTarget);
        }
        if !config.profiles.contains_key(&rule.profile) {
            return Err(PolicyError::MissingProfile);
        }
    }
    Ok(())
}

impl Capture {
    pub(super) fn install_rules(
        &mut self,
        rules: Option<Vec<Rule>>,
        proposed: &Configuration,
        at: DateTime<Utc>,
    ) {
        if let Some(rules) = rules {
            let saved: HashMap<_, _> = self.archives.iter().map(|s| (s.rule.target, s)).collect();
            self.archives = rules
                .into_iter()
                .map(|rule| {
                    let since = saved
                        .get(&rule.target)
                        .filter(|s| s.rule == rule)
                        .map_or(at, |s| s.since);
                    SavedRule { rule, since }
                })
                .collect();
        }
        for saved in &mut self.archives {
            if saved.rule.assigned(&self.settings.configuration) != saved.rule.assigned(proposed) {
                saved.since = at;
            }
        }
    }

    pub(super) fn validate_archives(
        &self,
        edit: &Configuration,
        rules: Option<&[Rule]>,
    ) -> Result<(), PolicyError> {
        let Some(rules) = rules else {
            return validate(edit, self.archives.iter().map(|s| &s.rule));
        };
        validate(edit, rules)?;
        let available: HashSet<_> = self
            .streams
            .values()
            .flat_map(|stream| stream.consumers.iter())
            .filter_map(|c| Some((Target::from(c.scope.resource), Channel::for_scope(c.scope)?)))
            .collect();
        let saved: HashMap<_, _> = self
            .archives
            .iter()
            .map(|s| (s.rule.target, &s.rule))
            .collect();
        for rule in rules {
            if saved.get(&rule.target) != Some(&rule)
                && rule
                    .channels
                    .iter()
                    .any(|c| !available.contains(&(rule.target, *c)))
            {
                return Err(PolicyError::UnknownTarget);
            }
        }
        Ok(())
    }
}

pub(crate) async fn hold(
    catalog: Option<&dyn Catalog>,
    edit: &Edit,
) -> Result<Option<Box<dyn Send>>, Error> {
    let mut seen = HashSet::new();
    let policies: Vec<_> = edit
        .archives
        .iter()
        .flatten()
        .map(|rule| rule.policy)
        .filter(|policy| seen.insert(*policy))
        .collect();
    if policies.is_empty() {
        return Ok(None);
    }
    catalog
        .ok_or(Error::PolicyUnavailable)?
        .hold(&policies)
        .await
        .map(Some)
        .map_err(|cause| {
            tracing::warn!(%cause, "archive policy could not be confirmed");
            Error::PolicyUnavailable
        })
}

pub(crate) async fn overview(
    mut view: Overview,
    catalog: Option<&dyn Catalog>,
    edit: Option<&Edit>,
) -> Result<Overview, Error> {
    if let Some(edit) = edit {
        hold(catalog, edit).await?;
    } else if let Some(catalog) = catalog {
        view.policies = Some(catalog.choices().await.map_err(|cause| {
            tracing::warn!(%cause, "archive policies could not be loaded");
            PolicyError::Unavailable
        })?);
    }
    Ok(view)
}
