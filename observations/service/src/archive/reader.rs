//! Only the registered domain adapter can confirm a human's current
//! entitlement to session evidence. Storage sees only Observations' grant.

use std::{num::NonZeroU32, time::Duration};

use prism3d_contracts::{
    host::identity_v1::{Action, Admission, Caller, Identity, IdentityError},
    observations::{
        archives_v1::{
            ArchiveAccess, ArchiveId, ArchiveReader, Gap, ReadError, RecordedSession, Request,
            Scope, Slice,
        },
        measurements_v1::{ResourceOwner, TimeRange},
    },
};
use tokio::time::{Instant, timeout_at};

use super::{ArchiveError, Archives, ChunkError, Published, Session};
use crate::{GraphBinding, Reply};

/// Release-selected limits for the entire request, never supplied by the user.
#[derive(Clone, Copy)]
pub struct ReadLimits {
    pub decoded_bytes: NonZeroU32,
    pub timeout_ms: NonZeroU32,
}

struct Reader<'a> {
    archives: &'a Archives<'a>,
    domain: ResourceOwner,
    identity: &'a dyn Identity,
    access: &'a dyn ArchiveAccess,
    limits: ReadLimits,
}

impl Archives<'_> {
    /// Recover a candidate ID for trusted composition, not a publication
    /// decision. The reader still checks the exact record and binding.
    ///
    /// # Errors
    /// Refuses an unavailable journal or a session without an intent.
    pub async fn reader_id(&self, session: Session) -> Result<ArchiveId, ReadError> {
        self.owner
            .store
            .archive_id(session)
            .await
            .map_err(refusal)?
            .map(Into::into)
            .ok_or(ReadError::Missing)
    }

    /// Bind a read-only view to a registered domain verifier and its Host
    /// caller audience. Give the app this port, not `Archives` itself.
    pub fn reader<'a>(
        &'a self,
        domain: ResourceOwner,
        identity: &'a dyn Identity,
        access: &'a dyn ArchiveAccess,
        limits: ReadLimits,
    ) -> impl ArchiveReader + 'a {
        Reader {
            archives: self,
            domain,
            identity,
            access,
            limits,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Decision {
    admission: Admission,
    scope: Scope,
}

impl Reader<'_> {
    async fn decide(&self, caller: &Caller, request: Request) -> Result<Decision, IdentityError> {
        let admission = self
            .identity
            .authorize(caller, Action::ViewWorkshop)
            .await?;
        let scope = self.access.authorize(caller, request).await?;
        scope.check(self.domain, request)?;
        Ok(Decision { admission, scope })
    }

    async fn recheck(
        &self,
        caller: &Caller,
        request: Request,
        original: Decision,
    ) -> Result<(), IdentityError> {
        if self.decide(caller, request).await? != original {
            return Err(IdentityError::Forbidden);
        }
        Ok(())
    }

    async fn publication(&self, scope: Scope) -> Result<Published, ReadError> {
        let session = match scope.session {
            RecordedSession::Print(record) => Session::print(record),
            RecordedSession::Drying { session, place } => Session::drying(session.into(), place),
        };
        self.archives
            .owner
            .store
            .scoped_publication(scope.archive.into(), session, scope.binding.into())
            .await
            .map_err(refusal)?
            .ok_or(ReadError::Missing)
    }

    async fn select(
        &self,
        caller: &Caller,
        request: Request,
        decision: Decision,
    ) -> Result<Slice, ReadError> {
        let publication = self.publication(decision.scope).await?;
        let binding = GraphBinding::from(decision.scope.binding);
        let mut remaining = self.limits.decoded_bytes.get() as usize;
        let mut observations = Vec::new();
        for (&frame, &reference) in publication.plan.frames.iter().zip(&publication.objects) {
            if frame.key.binding != binding
                || intersection(request.range, frame.key.range).is_none()
            {
                continue;
            }
            self.recheck(caller, request, decision).await?;
            let (rows, decoded) = self
                .archives
                .reopen(frame, reference, remaining)
                .await
                .map_err(refusal)?;
            remaining -= decoded;
            observations.extend(rows.into_iter().filter(|row| {
                request.range.start() <= row.observed_at && row.observed_at < request.range.end()
            }));
        }
        // The post-I/O owner snapshot orders this read against expiry.
        // A Storage lease alone can survive unlink. Later expiry cannot
        // recall this copy, but the final access checks can still deny it.
        if self.publication(decision.scope).await? != publication {
            return Err(ReadError::Unavailable);
        }
        let session_gaps = publication
            .plan
            .gaps
            .iter()
            .filter_map(|gap| {
                intersection(gap.over, request.range).map(|over| Gap {
                    over,
                    reason: gap.reason,
                })
            })
            .collect();
        Ok(Slice {
            observations,
            session_gaps,
        })
    }

    async fn authorized(&self, caller: &Caller, request: Request) -> Result<Slice, ReadError> {
        let decision = self.decide(caller, request).await?;
        let result = self.select(caller, request, decision).await;
        // Revocation also suppresses archive-specific errors.
        self.recheck(caller, request, decision).await?;
        result
    }
}

impl ArchiveReader for Reader<'_> {
    fn read<'a>(&'a self, caller: &'a Caller, request: Request) -> Reply<'a, Slice, ReadError> {
        Box::pin(async move {
            let deadline =
                Instant::now() + Duration::from_millis(self.limits.timeout_ms.get().into());
            match timeout_at(deadline, self.authorized(caller, request)).await {
                Ok(result) if Instant::now() < deadline => result,
                _ => Err(ReadError::Limit),
            }
        })
    }
}

fn intersection(a: TimeRange, b: TimeRange) -> Option<TimeRange> {
    TimeRange::new(a.start().max(b.start()), a.end().min(b.end()))
}

fn refusal(error: ArchiveError) -> ReadError {
    match error {
        ArchiveError::Pending => ReadError::Pending,
        ArchiveError::Expired => ReadError::Expired,
        ArchiveError::Chunk(ChunkError::Limit) => ReadError::Limit,
        ArchiveError::Conflict
        | ArchiveError::Invalid
        | ArchiveError::Database(_)
        | ArchiveError::Diverged
        | ArchiveError::OutOfRange(_)
        | ArchiveError::Metadata(_)
        | ArchiveError::Storage(_)
        | ArchiveError::Decoder(_)
        | ArchiveError::Chunk(_) => {
            tracing::warn!(%error, "could not verify archived readings");
            ReadError::Unavailable
        }
    }
}
