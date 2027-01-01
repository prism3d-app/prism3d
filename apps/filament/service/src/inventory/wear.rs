use std::{future::Future, pin::Pin};

use prism3d_contracts::{
    filament::abrasiveness_v1::{
        FilamentWearAccess, MachinesWearGrant, ReadError, UsageEvidence, WearReader,
    },
    machines::{JobId, MachineId},
};

use crate::{database::Pool, machines::CatchUpError, print_usage};

/// A read capability for the registered Machines consumer in this release.
pub struct WearPort {
    pool: Pool,
    access: FilamentWearAccess,
}

impl WearPort {
    pub fn new(pool: Pool, access: FilamentWearAccess) -> Self {
        Self { pool, access }
    }

    async fn read(
        &self,
        machine: MachineId,
        job: JobId,
    ) -> Result<Vec<UsageEvidence>, CatchUpError> {
        let mut tx = self.pool.read().await?;
        if !print_usage::history_verified(&mut tx).await? {
            return Err(CatchUpError::HistoryUnverifiable);
        }
        let records = print_usage::wear_for_job(&mut tx, machine, job).await?;
        tx.commit().await?;
        Ok(records)
    }
}

impl WearReader for WearPort {
    fn evidence<'a>(
        &'a self,
        grant: &'a MachinesWearGrant,
        machine: MachineId,
        job: JobId,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<UsageEvidence>, ReadError>> + Send + 'a>> {
        Box::pin(async move {
            self.access.authorize(grant)?;
            self.read(machine, job).await.map_err(|error| {
                tracing::warn!(%error, "Filament could not read retained wear evidence");
                ReadError::Unavailable
            })
        })
    }
}
