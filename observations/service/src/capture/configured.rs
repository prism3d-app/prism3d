//! Intersect saved choices with the session owner's evidence. Use the
//! configured order for the shared budget, never the order of a lookup.

use std::{collections::HashMap, sync::Arc};

use chrono::{DateTime, TimeDelta, Utc};
use prism3d_contracts::{
    observations::{
        capture_v1::{
            Revision,
            archives::{Channel, Rule, Target},
        },
        measurements_v1::BindingScope,
    },
    storage::objects_v1::policies::{Catalog, PolicyRef},
};
use uuid::Uuid;

use super::{ArchivePolicy, Provisional, Recorder};
use crate::archive::{ArchiveError, Attempt};

/// Only trusted composition supplies attempt identity and owner-verified
/// bindings. The optional prefix is a print-only request, not a ring size.
#[derive(Clone, Copy)]
pub struct ArchiveStart<'a> {
    pub archive: Uuid,
    pub attempt: Attempt,
    pub start: DateTime<Utc>,
    pub scopes: &'a [BindingScope],
    pub pre_event: Option<TimeDelta>,
}

pub(crate) struct Selection {
    revision: Revision,
    rule: Rule,
    scopes: Vec<BindingScope>,
    catalog: Arc<dyn Catalog>,
}

pub(crate) struct Resolved {
    pub revision: Revision,
    pub scopes: Vec<BindingScope>,
    pub policy: ArchivePolicy,
    pub approval: Approval,
}

pub(crate) struct Approval {
    catalog: Arc<dyn Catalog>,
    policy: PolicyRef,
}

impl Approval {
    pub(super) async fn confirm(&self, policy: &ArchivePolicy) -> Result<(), ArchiveError> {
        if self.catalog.initial(self.policy).await? != policy.location {
            return Err(ArchiveError::Conflict);
        }
        Ok(())
    }
}

impl Selection {
    // No sampler borrow during the destination check.
    pub(crate) async fn resolve(
        self,
        pre_event: Option<TimeDelta>,
    ) -> Result<Resolved, ArchiveError> {
        let location = self.catalog.initial(self.rule.policy).await?;
        Ok(Resolved {
            revision: self.revision,
            scopes: self.scopes,
            policy: ArchivePolicy {
                location,
                outcomes: self.rule.outcomes.into_iter().collect(),
                max_records: self.rule.max_records,
                retention: self
                    .rule
                    .retention_days
                    .map(|days| TimeDelta::days(i64::from(days.get()))),
                pre_event,
            },
            approval: Approval {
                catalog: self.catalog,
                policy: self.rule.policy,
            },
        })
    }
}

impl Recorder {
    pub(crate) fn configured(
        &self,
        request: ArchiveStart<'_>,
    ) -> Result<Option<Selection>, ArchiveError> {
        let config = &self.capture.settings.configuration;
        let target = Target::from(request.attempt.resource());
        let Some(saved) = self
            .capture
            .archives
            .iter()
            .find(|s| s.rule.target == target)
        else {
            return Ok(None);
        };
        let rule = &saved.rule;
        if !rule.assigned(config) {
            return Ok(None);
        }
        // No retroactive enrollment on restart. A prepared plan must be
        // resumed from Archives::selection, not regenerated from a new edit.
        if saved.since > request.start {
            return Err(ArchiveError::Conflict);
        }
        let scopes = selected_scopes(request, rule)?;
        Ok(Some(Selection {
            revision: self.archive_revision(),
            rule: rule.clone(),
            scopes,
            catalog: self.catalog.clone().ok_or(ArchiveError::Conflict)?,
        }))
    }

    /// Apply the saved profile to a verified attempt. No matching assignment
    /// means off. For running printers use the live delivery fence instead.
    ///
    /// # Errors
    /// Refuses unavailable placements, changed bindings and invalid prefixes.
    pub async fn provision_configured(
        &self,
        request: ArchiveStart<'_>,
    ) -> Result<Option<Provisional>, ArchiveError> {
        let Some(selection) = self.configured(request)? else {
            return Ok(None);
        };
        let resolved = selection.resolve(request.pre_event).await?;
        let mut provisional = self.provision(
            request.archive,
            request.attempt,
            request.start,
            &resolved.scopes,
            resolved.policy,
        )?;
        provisional.approval = Some(resolved.approval);
        Ok(Some(provisional))
    }
}

fn selected_scopes(
    request: ArchiveStart<'_>,
    rule: &Rule,
) -> Result<Vec<BindingScope>, ArchiveError> {
    let mut verified = HashMap::new();
    for &scope in request.scopes {
        let channel = Channel::for_scope(scope).ok_or(ArchiveError::Invalid)?;
        let matches = match request.attempt {
            Attempt::Print { target, .. } => Uuid::from(target.revision) == channel.revision,
            Attempt::Drying { .. } => request.pre_event.is_none(),
        };
        if !matches
            || scope.resource != request.attempt.resource()
            || verified.insert(channel, scope).is_some()
        {
            return Err(ArchiveError::Conflict);
        }
    }
    rule.channels
        .iter()
        .map(|key| verified.remove(key).ok_or(ArchiveError::Conflict))
        .collect()
}
