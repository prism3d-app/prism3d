//! Admission is issued once per request, after the private proxy's Host
//! subrequest. Worker tasks get no profile, session or authority to save.

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::identity_v1::{Caller, CallerAudience},
    slicer_v2::{Format, PlateId},
    storage::objects_v1::Content,
};
use project_service::{SliceLibrary, SliceSave};
use slicer_service::{
    Download, Error,
    model::{Job, RevisionId, Source},
    ports::{Access, Hold, Operation, Owner, Save, Scope},
};

#[derive(Clone, Copy)]
pub(super) struct Admission {
    pub owner: Owner,
    pub admin: bool,
}

pub(super) struct Workspace {
    pub audience: CallerAudience,
    pub library: SliceLibrary,
}

pub(super) fn refusal(status: StatusCode) -> Error {
    match status {
        StatusCode::NOT_FOUND => Error::Missing,
        StatusCode::CONFLICT => Error::Conflict,
        StatusCode::FORBIDDEN => Error::Forbidden,
        StatusCode::UNAUTHORIZED => Error::Unauthorized,
        StatusCode::PAYLOAD_TOO_LARGE => Error::Limit,
        StatusCode::INSUFFICIENT_STORAGE => Error::Space,
        StatusCode::TOO_MANY_REQUESTS => Error::Busy,
        StatusCode::REQUEST_TIMEOUT => Error::SaveTimeout,
        status if status.is_client_error() => Error::Invalid,
        _ => Error::Dependency,
    }
}

impl Workspace {
    async fn check(&self, sources: &[Source]) -> Result<(), Error> {
        let exact: Vec<_> = sources
            .iter()
            .filter_map(|source| match source {
                Source::Device(_) => None,
                Source::Library {
                    project,
                    file,
                    revision,
                } => Some((project.0, file.0, revision.0)),
            })
            .collect();
        if !exact.is_empty() {
            self.library.check(&exact).await.map_err(refusal)?;
        }
        Ok(())
    }
}

impl Access for Workspace {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }

    fn hold<'a>(&'a self, caller: &'a Caller, scope: Scope<'a>) -> Operation<'a, Hold> {
        Box::pin(async move {
            let admission = self
                .audience
                .evidence::<Admission>(caller)
                .or(Err(Error::Unauthorized))?;
            let printer = match scope {
                Scope::Configure(_) if !admission.admin => return Err(Error::Forbidden),
                Scope::Preferences(target) | Scope::Configure(target) | Scope::Slice(_, target) => {
                    Some(target)
                }
                Scope::File(_) | Scope::History(_) => None,
            };
            // Without Machines verification, an asserted connected ID is
            // neither a model-only selection nor proof of printer access.
            if printer.is_some_and(|p| p.connected.is_some()) {
                return Err(Error::Dependency);
            }
            match scope {
                Scope::File(source) | Scope::Slice(source, _) => self.check(&[source]).await?,
                Scope::History(sources) => self.check(sources).await?,
                Scope::Preferences(_) | Scope::Configure(_) => (),
            }
            Ok(Hold {
                owner: admission.owner,
                guard: Box::new(()),
            })
        })
    }

    fn save<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        bytes: Download,
        intent: Save,
    ) -> Operation<'a, RevisionId> {
        Box::pin(async move {
            let extension = match bytes.summary.format {
                Format::Gcode => "gcode",
                Format::Bgcode => "bgcode",
                Format::SlicedThreeMf => "3mf",
            };
            // Retain the lease while Library stages and verifies this file.
            // No second in-memory copy or caller-supplied path is involved.
            let path = bytes.stream.path().to_owned();
            let input = tokio::fs::File::open(path)
                .await
                .or(Err(Error::Missing))?
                .into_std()
                .await;
            let saved = self
                .library
                .save(SliceSave {
                    profile: hold.owner.0,
                    project: intent.destination.0,
                    save_id: intent.save_id,
                    name: intent.name,
                    extension,
                    result: (job.request.id.0, plate.0),
                    input,
                    expected: Content {
                        bytes: bytes.size,
                        sha256: bytes.checksum.0,
                    },
                })
                .await;
            drop(bytes);
            saved.map(RevisionId).map_err(refusal)
        })
    }
}
