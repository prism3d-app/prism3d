//! Admission is issued once per request, after the private proxy's Host
//! subrequest. Worker tasks get no profile, session or authority to save.

use std::{
    fs::File,
    os::unix::fs::{FileTypeExt, PermissionsExt},
    path::PathBuf,
    time::Duration,
};

use axum::{extract::Multipart, http::StatusCode};
use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::identity_v1::{Caller, CallerAudience},
    slicer_v2::{PlateId, publication::SavedBatch},
};
use project_service::{
    DeviceSliceSave, ServerSlice, SliceBatchOutput, SliceLibrary, SliceSave, SliceSource,
    VerifiedProfile,
};
use slicer_service::{
    Download, Error,
    model::{Job, Printer, ProjectId, RevisionId, Source},
    ports::{
        Access, Batch, BatchSource, DeviceSaved, Hold, Operation, Owner, Save, Scope, Selection,
    },
};

pub(super) struct Workspace {
    pub audience: CallerAudience,
    pub library: SliceLibrary,
    pub machines: Option<PathBuf>,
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

fn library_source(source: Source) -> Option<SliceSource> {
    match source {
        Source::Device(_) => None,
        Source::Library {
            project,
            file,
            revision,
        } => Some(SliceSource {
            project: project.0,
            file: file.0,
            revision: revision.0,
        }),
    }
}

impl Workspace {
    async fn target(&self, printer: &Printer) -> Result<(), Error> {
        let Some(id) = printer.connected else {
            return Ok(());
        };
        // Only the Workshop mounts this Machines-owned directory read-only.
        // Never reuse a previous grant or a connection to a replaced listener.
        let directory = self.machines.as_ref().ok_or(Error::Dependency)?;
        let socket = directory.join("targets.sock");
        let metadata = tokio::fs::symlink_metadata(directory)
            .await
            .or(Err(Error::Dependency))?;
        if !metadata.is_dir()
            || metadata.permissions().mode() & 0o077 != 0
            || !tokio::fs::symlink_metadata(&socket)
                .await
                .is_ok_and(|s| s.file_type().is_socket())
        {
            return Err(Error::Dependency);
        }
        // Leave most of Slicer's five-second admission window for Library.
        const TIMEOUT: Duration = Duration::from_secs(2);
        let client = reqwest::Client::builder()
            .unix_socket(socket)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TIMEOUT)
            .build()
            .or(Err(Error::Dependency))?;
        let response = client
            .post(format!("http://localhost/v1/slice-target/{}", id.0))
            .json(
                &serde_json::json!({"maker": printer.target.maker, "model": printer.target.model}),
            )
            .send()
            .await
            .or(Err(Error::Dependency))?;
        match response.status() {
            StatusCode::NO_CONTENT => Ok(()),
            StatusCode::NOT_FOUND => Err(Error::Missing),
            StatusCode::UNPROCESSABLE_ENTITY => Err(Error::Invalid),
            _ => Err(Error::Dependency),
        }
    }

    async fn check(&self, sources: &[Source]) -> Result<(), Error> {
        let exact: Vec<_> = sources.iter().copied().filter_map(library_source).collect();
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
                .evidence::<VerifiedProfile>(caller)
                .or(Err(Error::Unauthorized))?;
            match scope {
                Scope::Configure(_) if !admission.is_admin() => return Err(Error::Forbidden),
                Scope::Preferences(target) | Scope::Configure(target) | Scope::Slice(_, target) => {
                    self.target(target).await?;
                }
                Scope::Profiles
                | Scope::BrowserEngines
                | Scope::Publish
                | Scope::File(_)
                | Scope::History(_) => (),
            }
            match scope {
                Scope::File(source) | Scope::Slice(source, _) => self.check(&[source]).await?,
                Scope::History(sources) => self.check(sources).await?,
                Scope::Profiles
                | Scope::BrowserEngines
                | Scope::Publish
                | Scope::Preferences(_)
                | Scope::Configure(_) => {}
            }
            Ok(Hold {
                owner: Owner(admission.id()),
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
            let (metadata, input) = library_output(job, plate, &bytes).await?;
            let saved = self
                .library
                .save(SliceSave {
                    profile: hold.owner.0,
                    project: intent.destination.0,
                    save_id: intent.save_id,
                    name: intent.name,
                    job: job.request.id.0,
                    metadata,
                    input,
                })
                .await;
            drop(bytes);
            saved.map(RevisionId).map_err(refusal)
        })
    }

    fn save_device<'a>(
        &'a self,
        hold: &'a Hold,
        job: &'a Job,
        plate: PlateId,
        bytes: Download,
        upload: Multipart,
    ) -> Operation<'a, DeviceSaved> {
        Box::pin(async move {
            let (metadata, output) = library_output(job, plate, &bytes).await?;
            let saved = self
                .library
                .save_device(DeviceSliceSave {
                    profile: hold.owner.0,
                    job: job.request.id.0,
                    metadata,
                    output,
                    upload,
                })
                .await;
            drop(bytes);
            let saved = saved.map_err(refusal)?;
            Ok(DeviceSaved {
                project_id: ProjectId(saved.project_id),
                source_revision_id: RevisionId(saved.source_revision_id),
                revision_id: RevisionId(saved.revision_id),
            })
        })
    }

    fn save_batch<'a>(
        &'a self,
        selection: Selection<'a>,
        intent: Batch,
    ) -> Operation<'a, SavedBatch> {
        Box::pin(async move {
            let owner = selection.owner().0;
            let (batch, kind) = match intent {
                Batch::Library(plan) => (
                    SliceLibrary::prepare_batch(owner, plan),
                    BatchSource::Library,
                ),
                Batch::Device(upload) => (
                    self.library.prepare_device_batch(owner, upload).await,
                    BatchSource::Device,
                ),
            };
            let batch = batch.map_err(refusal)?;
            if let Some(saved) = self.library.replay_batch(&batch).await.map_err(refusal)? {
                return Ok(saved);
            }
            let selected = match selection.read(batch.items(), kind).await {
                Ok(selected) => selected,
                Err(error) => {
                    // A concurrent publisher can commit just as a private job expires.
                    return self
                        .library
                        .replay_batch(&batch)
                        .await
                        .map_err(refusal)?
                        .ok_or(error);
                }
            };
            let mut outputs = Vec::with_capacity(selected.len());
            for (item, result) in batch.items().iter().zip(&selected) {
                let (metadata, input) =
                    library_output(&result.job, item.plate, &result.output).await?;
                outputs.push(SliceBatchOutput {
                    job: result.job.request.id.0,
                    metadata,
                    input,
                });
            }
            let saved = self.library.save_batch(batch, outputs).await;
            drop(selected);
            saved.map_err(refusal)
        })
    }
}

async fn library_output(
    job: &Job,
    plate: PlateId,
    bytes: &Download,
) -> Result<(ServerSlice, File), Error> {
    let selected = job
        .plates
        .iter()
        .find(|entry| entry.id == plate)
        .ok_or(Error::Missing)?;
    let metadata = ServerSlice {
        source: library_source(job.request.source),
        plate: selected.id,
        number: None,
        engine_version: job.version.clone(),
        settings: selected.settings.clone(),
        settings_sha256: selected.settings_digest.0,
        target: job.request.printer.target.clone(),
        connected_printer: job.request.printer.connected.map(|id| id.0),
        input_encoding: selected.encoding,
        input_bytes: selected.input_bytes,
        input_sha256: selected.checksum.0,
        output_format: bytes.summary.format,
        output_bytes: bytes.size,
        output_sha256: bytes.checksum.0,
        estimates: bytes.summary.estimates.clone(),
    };
    // The caller holds the lease through Library staging and verification.
    // Neither a caller-supplied path nor a second in-memory copy is involved.
    let input = tokio::fs::File::open(bytes.stream.path())
        .await
        .or(Err(Error::Missing))?
        .into_std()
        .await;
    Ok((metadata, input))
}
