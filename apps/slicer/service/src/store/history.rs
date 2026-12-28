//! Only a verified, complete owner inventory permits deletion of temporary
//! files. Never translate a query or decode failure to an empty inventory.

use super::*;
use crate::{Jobs, Temporary, model::State};
use prism3d_contracts::storage::{
    objects_v1::ObjectId,
    temporary_v1::{Files, Mount, MountError},
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

#[derive(sqlx::FromRow)]
struct Links {
    job: Uuid,
    plate: Uuid,
    input_id: Option<Uuid>,
    output_id: Option<Uuid>,
}

fn verify_record(
    record: &Record,
    id: Uuid,
    owner: Uuid,
    links: &mut HashMap<(Uuid, Uuid), bool>,
) -> Result<(), Error> {
    if record.owner.0 != owner || record.job.request.id.0 != id {
        return Err(Error::Integrity);
    }
    crate::model::validate(&record.job.plates)?;
    for plate in &record.job.plates {
        let expected = match plate.state {
            State::SliceAgain | State::Superseded => None,
            State::Sliced(_) => Some(true),
            _ => Some(false),
        };
        if links.remove(&(id, plate.id.0)) != expected {
            return Err(Error::Integrity);
        }
    }
    Ok(())
}

impl Store {
    pub async fn mount(
        &self,
        temporary: Temporary,
        now: DateTime<Utc>,
    ) -> Result<Arc<dyn Files>, StartError> {
        let empty = self
            .verified_history()
            .await
            .or(Err(StartError::Temporary))?;
        let (history, mode) = self.identity(empty).await.or(Err(StartError::Temporary))?;
        let files = temporary
            .area
            .mount(&temporary.grant, history, mode)
            .await
            .map_err(|error| match error {
                MountError::Preallocation => StartError::Preallocation,
                MountError::Storage(_) => StartError::Temporary,
            })?;
        self.sweep(files.as_ref(), now)
            .await
            .or(Err(StartError::Temporary))?;
        Ok(files)
    }

    async fn identity(&self, empty: bool) -> Result<(Uuid, Mount), Error> {
        let read = Query::select().column("identity_id").from(HISTORY).take();
        let existing: Option<(Uuid,)> = backend!(self, |db, builder| {
            fetch!(db, builder, read, fetch_optional)
        });
        if let Some((id,)) = existing {
            return Ok((id, Mount::Resume));
        }
        if !empty {
            return Err(Error::Integrity);
        }
        let id = Uuid::new_v4();
        let write = Query::insert()
            .into_table(HISTORY)
            .columns(["singleton", "identity_id"])
            .values_panic([1_i32.into(), id.into()])
            .take();
        backend!(self, |db, builder| {
            execute!(db, builder, write);
        });
        Ok((id, Mount::Fresh))
    }

    async fn links(&self) -> Result<Vec<Links>, Error> {
        let read = Query::select()
            .columns(["job", "plate", "input_id", "output_id"])
            .from(PLATES)
            .take();
        Ok(backend!(self, |db, builder| {
            fetch!(db, builder, read, fetch_all)
        }))
    }

    async fn verified_history(&self) -> Result<bool, Error> {
        let read = Query::select()
            .columns(["id", "owner", "document"])
            .from(JOBS)
            .take();
        let rows: Vec<(Uuid, Uuid, String)> =
            backend!(self, |db, builder| { fetch!(db, builder, read, fetch_all) });
        let mut links: HashMap<_, _> = self
            .links()
            .await?
            .into_iter()
            .map(|row| ((row.job, row.plate), row.output_id.is_some()))
            .collect();
        let empty = rows.is_empty();
        for (id, owner, text) in rows {
            let record: Record = serde_json::from_str(&text)?;
            verify_record(&record, id, owner, &mut links)?;
        }
        if !links.is_empty() {
            return Err(Error::Integrity);
        }
        Ok(empty)
    }

    async fn repair(
        &self,
        links: Vec<Links>,
        missing: HashSet<Uuid>,
        now: DateTime<Utc>,
    ) -> Result<(), Error> {
        let mut jobs = HashMap::new();
        let mut discard = Vec::new();
        let mut keep = Vec::new();
        for row in links {
            let lost_input = row.input_id.is_some_and(|id| missing.contains(&id));
            let lost_output = row.output_id.is_some_and(|id| missing.contains(&id));
            if !lost_input && !lost_output {
                continue;
            }
            if row.output_id.is_some() && !lost_output {
                keep.push(row);
                continue;
            }
            let record = match jobs.entry(row.job) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(self.find(JobId(row.job)).await?.ok_or(Error::Integrity)?)
                }
            };
            record.job.plate(PlateId(row.plate))?.state = State::SliceAgain;
            record.job.finish(now);
            discard.push(row);
        }
        self.commit_repair(jobs, keep, discard).await
    }

    // Preserve a complete result even if its source has gone. For every
    // other affected plate, the state and its lost links change together.
    async fn commit_repair(
        &self,
        jobs: HashMap<Uuid, Record>,
        keep: Vec<Links>,
        discard: Vec<Links>,
    ) -> Result<(), Error> {
        backend!(self, |db, builder| {
            let mut tx = db.begin().await?;
            for row in keep {
                let detach = Query::update()
                    .table(PLATES)
                    .value("input_id", Option::<Uuid>::None)
                    .and_where(Expr::col("job").eq(row.job))
                    .and_where(Expr::col("plate").eq(row.plate))
                    .take();
                execute!(&mut *tx, builder, detach);
            }
            for row in discard {
                let remove = Query::delete()
                    .from_table(PLATES)
                    .and_where(Expr::col("job").eq(row.job))
                    .and_where(Expr::col("plate").eq(row.plate))
                    .take();
                execute!(&mut *tx, builder, remove);
            }
            for record in jobs.values() {
                execute!(&mut *tx, builder, capacity::update(record)?);
            }
            tx.commit().await?;
        });
        Ok(())
    }

    pub async fn sweep(&self, files: &dyn Files, now: DateTime<Utc>) -> Result<(), Error> {
        let links = self.links().await?;
        let mut live = Vec::<ObjectId>::new();
        for row in &links {
            live.extend(
                [row.input_id, row.output_id]
                    .into_iter()
                    .flatten()
                    .map(ObjectId::from),
            );
        }
        let missing = files.reconcile(&live).await?;
        if !missing.is_empty() {
            // Storage removed nothing in this pass. Verify owner consistency
            // before detaching only the refs that can no longer be served.
            self.verified_history().await?;
            self.repair(links, missing.into_iter().map(Uuid::from).collect(), now)
                .await?;
        }
        Ok(())
    }
}

impl Jobs {
    // Called only under the owner gate, including on idle ticks. Once an
    // expired download drops its read lease, the next tick reclaims the file.
    pub(crate) async fn expire(&self, now: DateTime<Utc>) -> Result<(), Error> {
        self.store.expire(now).await?;
        self.store.sweep(self.files.as_ref(), now).await
    }
}
