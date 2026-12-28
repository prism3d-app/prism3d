//! Bind the Machines verifier and the Observations reader per recorded job.

use std::{sync::Arc, time::Duration};

use printer_service::print_archives::Reopen;
use prism3d_contracts::{
    observations::{
        archives_v1::{ArchiveReader, ReadError, Request},
        measurements_v1::ResourceOwner,
    },
    storage::objects_v1::{ManagedObjects, OwnerGrant},
};
use prism3d_observations::{
    Observations,
    archive::{ReadLimits, Session},
};

/// Give Machines only the bounded read path, not the owner's Storage
/// namespace or its authority to publish, move or release an archive.
#[must_use]
pub fn print_archives(
    owner: Arc<Observations>,
    storage: Arc<dyn ManagedObjects>,
    grant: Arc<OwnerGrant>,
    limits: ReadLimits,
) -> Arc<Reopen> {
    Arc::new(move |read| {
        let owner = owner.clone();
        let storage = storage.clone();
        let grant = grant.clone();
        Box::pin(async move {
            let archives = owner.archives(storage.as_ref(), &grant);
            // Include ID resolution in the same deadline as the verified read.
            let timeout = Duration::from_millis(limits.timeout_ms.get().into());
            tokio::time::timeout(timeout, async {
                let record = read.terminal.record.ok_or(ReadError::Missing)?;
                let archive = archives.reader_id(Session::print(record)).await?;
                let access = read
                    .owner
                    .access(read.identity, archive, read.terminal, read.key);
                let reader =
                    archives.reader(ResourceOwner::Machines, read.identity, &access, limits);
                let request = Request {
                    archive,
                    series: read.terminal.attempt.binding.series,
                    range: read.range,
                };
                reader.read(read.caller, request).await
            })
            .await
            .unwrap_or(Err(ReadError::Limit))
        })
    })
}
