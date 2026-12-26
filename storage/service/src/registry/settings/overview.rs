use std::collections::BTreeSet;
use std::time::Duration;

use futures_util::{StreamExt, TryStreamExt, stream};
use prism3d_contracts::host::identity_v1::Caller;
use prism3d_contracts::storage::objects_v1::{LocationId, StorageError};
use prism3d_contracts::storage::warnings_v1::WarningState;
use serde::Serialize;
use tokio::time::Instant;
use uuid::Uuid;

use super::policy::Policy;
use super::{Error, Suggestion, Warning};
use crate::registry::store::CatalogEntry;
use crate::registry::{Admin, AdminError, Capacity, CapacitySettings};

/// Non-secret view for the authenticated Admin. The owner can further restrict
/// removal based on its own bindings without returning the underlying records.
#[derive(Serialize)]
pub struct Overview {
    suggestion: Option<Suggestion>,
    transfers: Transfers,
    roots: BTreeSet<String>,
    can_add_s3: bool,
    locations: Vec<Destination>,
    policies: Vec<Policy>,
}

#[derive(Serialize)]
struct Transfers {
    pending: i64,
    switched: i64,
    readers: usize,
}

impl Overview {
    /// Keep the release's initial destination and any owner-bound locations.
    pub fn protect(&mut self, bound: impl Fn(Uuid) -> bool) {
        for location in &mut self.locations {
            location.removable &= !bound(location.id);
        }
    }
}

#[derive(Serialize)]
struct Destination {
    id: Uuid,
    name: String,
    revision: Uuid,
    kind: &'static str,
    removable: bool,
    health: &'static str,
    capacity: Option<Budget>,
}

#[derive(Serialize)]
struct Budget {
    charged_bytes: String,
    pending_bytes: String,
    available_bytes: String,
    free_bytes: Option<String>,
    quota_bytes: Option<String>,
    admin_quota_bytes: Option<String>,
    deployment_limit_bytes: Option<String>,
    warning: Warning,
    low: Option<bool>,
}

impl Budget {
    fn measured(report: &CapacitySettings, capacity: &Capacity) -> Self {
        let available = capacity.available_bytes();
        let low = match report.threshold.evaluate(available, capacity.quota_bytes) {
            WarningState::Low => Some(true),
            WarningState::AboveThreshold | WarningState::Disabled => Some(false),
            WarningState::NoLimit | WarningState::Unavailable => None,
        };
        Self {
            charged_bytes: capacity.charged_bytes.to_string(),
            pending_bytes: capacity.pending_bytes.to_string(),
            available_bytes: available.to_string(),
            free_bytes: capacity
                .local
                .as_ref()
                .map(|space| space.free_bytes.to_string()),
            quota_bytes: capacity.quota_bytes.map(|bytes| bytes.to_string()),
            admin_quota_bytes: report.admin_quota_bytes.map(|bytes| bytes.to_string()),
            deployment_limit_bytes: capacity
                .deployment_limit_bytes
                .map(|bytes| bytes.to_string()),
            warning: report.threshold.into(),
            low,
        }
    }
}

pub(super) fn safe_key(name: &str) -> bool {
    (1..=80).contains(&name.chars().count())
        && name == name.trim()
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

fn probe_cutoff() -> Instant {
    // Leave two seconds of the request deadline for the final Host recheck.
    Instant::now() + super::DEADLINE - Duration::from_secs(2)
}

pub(super) async fn load(admin: &Admin<'_>, caller: &Caller) -> Result<Overview, Error> {
    let cutoff = probe_cutoff();
    admin.authorize(caller).await?;
    let registry = admin.registry;
    let entries = registry.store.catalog().await?;
    let mut roots: BTreeSet<_> = registry
        .roots
        .keys()
        .filter(|key| safe_key(key))
        .cloned()
        .collect();
    for entry in &entries {
        roots.remove(&entry.root_key);
    }
    // Verify the caller on both sides of the complete read, not once per
    // destination: ingress verification can involve an external identity provider.
    let policies = registry.store.policies().await.map_err(AdminError::from)?;
    let mut used: BTreeSet<Uuid> = policies
        .iter()
        .flat_map(|policy| {
            let rule = policy.placement;
            [Some(rule.initial), rule.transition.map(|t| t.destination)]
                .into_iter()
                .flatten()
                .map(Uuid::from)
        })
        .collect();
    let suggestion = registry.store.suggestion().await?;
    used.extend(suggestion.as_ref().map(|current| current.id));
    let (total, switched) = registry
        .store
        .transfer_totals()
        .await
        .map_err(AdminError::from)?;
    let mut overview = Overview {
        suggestion,
        transfers: Transfers {
            pending: total - switched,
            switched,
            readers: registry.readers.count().map_err(AdminError::from)?,
        },
        roots,
        can_add_s3: registry.s3.is_some(),
        locations: destinations(entries, cutoff, |id| registry.capacity_settings(id)).await?,
        policies: policies.into_iter().map(Policy::from).collect(),
    };
    overview.protect(|id| used.contains(&id));
    admin.authorize(caller).await?;
    Ok(overview)
}

async fn destinations<F>(
    entries: Vec<CatalogEntry>,
    cutoff: Instant,
    probe: impl Fn(LocationId) -> F,
) -> Result<Vec<Destination>, Error>
where
    F: Future<Output = Result<CapacitySettings, StorageError>>,
{
    // Bound parallel disk and remote probes while retaining the catalog order.
    stream::iter(entries)
        .map(|entry| {
            let check = probe(entry.id.into());
            destination(entry, cutoff, check)
        })
        .buffered(4)
        .try_collect()
        .await
}

async fn destination(
    entry: CatalogEntry,
    cutoff: Instant,
    probe: impl Future<Output = Result<CapacitySettings, StorageError>>,
) -> Result<Destination, Error> {
    let kind = if entry.bucket {
        "s3"
    } else if entry.initial {
        "local"
    } else {
        "mount"
    };
    let mut item = Destination {
        id: entry.id,
        name: entry.name,
        revision: entry.revision,
        kind,
        removable: false,
        health: "unavailable",
        capacity: None,
    };
    // Never start queued I/O once the shared probe budget has expired.
    let now = Instant::now();
    if now >= cutoff {
        return Ok(item);
    }
    let deadline = cutoff.min(now + Duration::from_secs(3));
    let Ok(result) = tokio::time::timeout_at(deadline, probe).await else {
        return Ok(item);
    };
    let report = result.map_err(AdminError::from)?;
    if Uuid::from(report.revision) != entry.revision {
        return Err(Error::Conflict);
    }
    match &report.capacity {
        Ok(capacity) => {
            item.health = "available";
            item.removable = !entry.initial && !entry.retained;
            item.capacity = Some(Budget::measured(&report, capacity));
        }
        Err(StorageError::WrongRoot) => item.health = "wrong_root",
        Err(StorageError::Unavailable) => {}
        Err(StorageError::Conflict | StorageError::Missing) => return Err(Error::Conflict),
        Err(StorageError::Forbidden) => return Err(Error::Forbidden),
        Err(
            StorageError::Uncertain
            | StorageError::Unverified
            | StorageError::InvalidRange
            | StorageError::Capacity,
        ) => item.health = "unknown",
    }
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::LocationRevision;
    use prism3d_contracts::storage::warnings_v1::Threshold;

    fn entry(n: u128, revision: Uuid) -> CatalogEntry {
        CatalogEntry {
            id: Uuid::from_u128(n),
            name: n.to_string(),
            root_key: n.to_string(),
            revision,
            initial: false,
            bucket: true,
            retained: false,
        }
    }

    #[tokio::test]
    async fn a_probe_cannot_publish_an_obsolete_or_unauthorized_capacity_reading() {
        let revision = Uuid::new_v4();
        let stale = destination(
            entry(2, revision),
            probe_cutoff(),
            probe(Uuid::from_u128(2).into(), Uuid::new_v4()),
        );
        assert_eq!(stale.await.err(), Some(Error::Conflict));
        for (failure, expected) in [
            (StorageError::Missing, Error::Conflict),
            (StorageError::Conflict, Error::Conflict),
            (StorageError::Forbidden, Error::Forbidden),
        ] {
            let report = CapacitySettings {
                revision: LocationRevision(revision),
                threshold: Threshold::Off,
                admin_quota_bytes: None,
                capacity: Err(failure),
            };
            let result = destination(
                entry(2, revision),
                probe_cutoff(),
                std::future::ready(Ok(report)),
            )
            .await;
            assert_eq!(result.err(), Some(expected));
        }
    }

    async fn probe(id: LocationId, revision: Uuid) -> Result<CapacitySettings, StorageError> {
        assert!(Uuid::from(id).as_u128() <= 9, "started a third batch");
        if Uuid::from(id) != Uuid::from_u128(2) {
            return std::future::pending().await;
        }
        Ok(CapacitySettings {
            revision: LocationRevision(revision),
            threshold: Threshold::Off,
            admin_quota_bytes: None,
            capacity: Ok(Capacity {
                deployment_limit_bytes: Some(8192),
                quota_bytes: Some(8192),
                charged_bytes: 4096,
                pending_bytes: 0,
                local: None,
            }),
        })
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_batches_do_not_hide_completed_probes_or_consume_the_authorization_window() {
        let revision = Uuid::new_v4();
        let entries = (1..=12).map(|n| entry(n, revision)).collect();
        let start = Instant::now();
        let report = destinations(entries, probe_cutoff(), |id| probe(id, revision))
            .await
            .unwrap();
        assert!(start.elapsed() < super::super::DEADLINE);
        assert_eq!(report.len(), 12);
        assert_eq!(report[1].capacity.as_ref().unwrap().available_bytes, "4096");
        assert_eq!(
            report
                .iter()
                .filter(|item| item.health == "unavailable"
                    && item.capacity.is_none()
                    && !item.removable)
                .count(),
            11
        );
    }
}
