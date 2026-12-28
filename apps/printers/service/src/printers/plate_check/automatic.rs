//! The verdict-only probe never returns pixels or publishes an alert.
//! Bambu preparation owns the job identity and rechecks it after camera I/O.
use uuid::Uuid;

use super::{Calibration, Check, Checks, Intent, PlateAdvisory, alert_intent, photograph, store};
use crate::database::Pool;
#[cfg(unix)]
use crate::database::Transaction;
use crate::printers::{Cameras, store::Connection};

pub struct Probe {
    printer: Uuid,
    calibration: Calibration,
}

impl Probe {
    /// Load under the caller's printer lock, but do not keep it while capturing.
    #[cfg(unix)]
    pub async fn configured(db: &mut Transaction<'_>, printer: Uuid) -> sqlx::Result<Option<Self>> {
        if !store::enabled(db, printer).await? {
            return Ok(None);
        }
        let calibration = store::load(db, printer).await?;
        Ok(Some(Self {
            printer,
            calibration,
        }))
    }

    #[cfg(unix)]
    pub fn revision(&self) -> Uuid {
        self.calibration.revision
    }

    #[cfg(unix)]
    pub async fn run(self, pool: &Pool, cameras: &Cameras, context: Uuid) -> PlateAdvisory {
        self.inspect(pool, cameras, context)
            .await
            .map_or(PlateAdvisory::Unavailable, |check| check.result.verdict)
    }

    async fn inspect(self, pool: &Pool, cameras: &Cameras, context: Uuid) -> Option<Check> {
        let photo = photograph(
            pool,
            cameras,
            self.printer,
            self.calibration,
            true,
            Some(context),
        )
        .await
        .ok()?;
        Check::from_photo(photo).ok()
    }

    #[cfg(unix)]
    pub async fn current(
        db: &mut Transaction<'_>,
        printer: Uuid,
        revision: Uuid,
    ) -> sqlx::Result<bool> {
        store::current(db, printer, revision).await
    }
}

pub(in crate::printers) fn observe(
    pool: &Pool,
    cameras: &Cameras,
    checks: &Checks,
    printer: &Connection,
    job: Uuid,
    revision: Uuid,
) -> tokio::task::JoinHandle<()> {
    let (pool, cameras, checks) = (pool.clone(), cameras.clone(), checks.clone());
    let run = Preparation {
        printer: printer.id,
        binding: printer.revision,
        job,
        revision,
    };
    // The session must continue polling and accepting Stop while the camera is busy.
    tokio::spawn(async move {
        if let Err(error) = preparation(&pool, &cameras, &checks, run).await {
            tracing::warn!(%job, %error, "preparation plate check failed");
        }
    })
}

struct Preparation {
    printer: Uuid,
    binding: Uuid,
    job: Uuid,
    revision: Uuid,
}

async fn preparation(
    pool: &Pool,
    cameras: &Cameras,
    checks: &Checks,
    Preparation {
        printer,
        binding,
        job,
        revision,
    }: Preparation,
) -> sqlx::Result<()> {
    let mut tx = pool.begin().await?;
    if !store::claim(&mut tx, printer, binding, job, revision).await? {
        return Ok(());
    }
    let probe = Probe {
        printer,
        calibration: store::load(&mut tx, printer).await?,
    };
    tx.commit().await?;
    let intent = alert_intent(
        Intent::preparation(
            pool,
            printer,
            revision,
            probe.calibration.still_revision,
            binding,
            job,
        )
        .await,
    );
    let name = probe.calibration.name.clone();
    let check = probe.inspect(pool, cameras, job).await;
    let advisory = check
        .as_ref()
        .map_or(PlateAdvisory::Unavailable, |check| check.result.verdict);
    if store::publish(pool, printer, binding, job, revision, advisory).await?
        && let Some(check) = check
    {
        check.notify(pool, checks, intent, &name).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
