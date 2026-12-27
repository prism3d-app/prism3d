//! Verified dryer evidence for the trusted capture worker and the separate
//! Observations reader. Neither port controls an appliance.

mod store;

use std::{future::Future, pin::Pin};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    filament::drying_v1::SessionId,
    host::identity_v1::{AdmissionTarget, Caller, Identity, IdentityError},
    observations::{
        archives_v1::{ArchiveAccess, ArchiveId, RecordedSession, Request, Scope},
        measurements_v1::{BindingScope, PlaceId, ResourceOwner, TimeRange},
    },
};
use uuid::Uuid;

use crate::Database;

// SQL timestamps in inventory have microsecond precision. Keep just the
// detector edges, not a second copy of the underlying measurements.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Edges {
    start: DateTime<Utc>,
    end: Option<DateTime<Utc>>,
    last: DateTime<Utc>,
}

pub(crate) fn detector_edges(
    start: DateTime<Utc>,
    end: Option<DateTime<Utc>>,
    last: DateTime<Utc>,
) -> sqlx::Result<serde_json::Value> {
    serde_json::to_value(Edges { start, end, last })
        .map_err(|error| sqlx::Error::Encode(Box::new(error)))
}

/// A detector-confirmed finish or just the observed prefix of an interrupted run.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Succeeded,
    Interrupted,
}

/// One committed session and the exact meter assignments that witnessed it.
/// This is evidence for release composition, not a user read grant.
#[derive(Debug, Eq, PartialEq)]
pub struct DryingCapture {
    session: SessionId,
    place: PlaceId,
    revision: Uuid,
    range: TimeRange,
    outcome: Outcome,
    meters: Vec<BindingScope>,
}

impl DryingCapture {
    /// Resolve a terminal session from one Filament snapshot. Missing or
    /// ambiguous evidence cannot select an archive.
    ///
    /// # Errors
    /// Returns the owner database error if the snapshot cannot be verified.
    pub async fn resolve(pool: &Database, session: SessionId) -> sqlx::Result<Option<Self>> {
        store::resolve(pool, session).await
    }

    /// Stable session shared by all credited spool visits.
    #[must_use]
    pub fn session(&self) -> SessionId {
        self.session
    }

    /// The dryer that recorded the run.
    #[must_use]
    pub fn place(&self) -> PlaceId {
        self.place
    }

    /// Half-open selection bounds, not a finish time for interrupted runs.
    #[must_use]
    pub fn range(&self) -> TimeRange {
        self.range
    }

    /// Terminal evidence for the configured outcome filter.
    #[must_use]
    pub fn outcome(&self) -> Outcome {
        self.outcome
    }

    /// Power and optional cumulative energy, with their independent assignment
    /// intervals for the recorder. Read access is narrower than registration.
    #[must_use]
    pub fn meters(&self) -> &[BindingScope] {
        &self.meters
    }

    /// Bind the archive ID recovered by the trusted worker from Observations'
    /// selection for this session and place. Never bind request parameters.
    /// The reader independently verifies the association in its journal.
    pub fn access<'a>(
        &'a self,
        pool: &'a Database,
        identity: &'a dyn Identity,
        archive: ArchiveId,
    ) -> impl ArchiveAccess + 'a {
        Access {
            capture: self,
            pool,
            identity,
            archive,
        }
    }
}

struct Access<'a> {
    capture: &'a DryingCapture,
    pool: &'a Database,
    identity: &'a dyn Identity,
    archive: ArchiveId,
}

impl ArchiveAccess for Access<'_> {
    fn authorize<'a>(
        &'a self,
        caller: &'a Caller,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Scope, IdentityError>> + Send + 'a>> {
        Box::pin(async move {
            self.identity
                .admit(caller, AdmissionTarget::Inventory)
                .await?;
            let current = DryingCapture::resolve(self.pool, self.capture.session)
                .await
                .map_err(|error| {
                    tracing::warn!(%error, "could not verify dryer archive");
                    IdentityError::Unavailable
                })?
                .filter(|current| current == self.capture)
                .ok_or(IdentityError::Forbidden)?;
            let meter = current
                .meters
                .iter()
                .find(|m| m.series == request.series)
                .ok_or(IdentityError::Forbidden)?;
            let scope = Scope {
                archive: self.archive,
                session: RecordedSession::Drying {
                    session: current.session,
                    place: current.place,
                },
                binding: BindingScope {
                    from: current.range.start(),
                    until: Some(current.range.end()),
                    ..*meter
                },
            };
            scope.check(ResourceOwner::Filament, request)?;
            Ok(scope)
        })
    }
}
