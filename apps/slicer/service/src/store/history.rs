//! Only a verified, complete owner inventory permits deletion of temporary
//! files. Never translate a query or decode failure to an empty inventory.

use super::*;
use crate::{Jobs, Temporary, model::State};
use prism3d_contracts::storage::{
    objects_v1::ObjectId,
    temporary_v1::{Files, Mount},
};
use std::{collections::HashMap, sync::Arc};

type Links = (Uuid, Uuid, Uuid, Option<Uuid>);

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
        let records = self
            .verified_history()
            .await
            .or(Err(StartError::Temporary))?;
        let (history, mode) = self
            .identity(temporary.restore, records.is_empty())
            .await
            .or(Err(StartError::Temporary))?;
        let files = temporary
            .area
            .mount(&temporary.grant, history, mode)
            .await
            .or(Err(StartError::Temporary))?;
        if mode == Mount::Restore {
            self.restored(records, now)
                .await
                .or(Err(StartError::Temporary))?;
        }
        self.sweep(files.as_ref())
            .await
            .or(Err(StartError::Temporary))?;
        Ok(files)
    }

    async fn identity(&self, restore: bool, empty: bool) -> Result<(Uuid, Mount), Error> {
        let read = Query::select().column("identity_id").from(HISTORY).take();
        let existing: Option<(Uuid,)> = backend!(self, |db, builder| {
            fetch!(db, builder, read, fetch_optional)
        });
        if let Some((id,)) = existing {
            return Ok((
                id,
                if restore {
                    Mount::Restore
                } else {
                    Mount::Resume
                },
            ));
        }
        if !empty || restore {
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

    async fn verified_history(&self) -> Result<Vec<Record>, Error> {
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
            .map(|(job, plate, _, output)| ((job, plate), output.is_some()))
            .collect();
        let mut records = Vec::new();
        for (id, owner, text) in rows {
            let record: Record = serde_json::from_str(&text)?;
            verify_record(&record, id, owner, &mut links)?;
            records.push(record);
        }
        if !links.is_empty() {
            return Err(Error::Integrity);
        }
        Ok(records)
    }

    async fn restored(&self, mut records: Vec<Record>, now: DateTime<Utc>) -> Result<(), Error> {
        let mut updates = Vec::new();
        for record in &mut records {
            for plate in &mut record.job.plates {
                plate.state = State::SliceAgain;
            }
            record.job.finish(now);
            updates.push(capacity::update(record)?);
        }
        let clear = Query::delete().from_table(PLATES).take();
        backend!(self, |db, builder| {
            let mut tx = db.begin().await?;
            execute!(&mut *tx, builder, clear);
            for update in updates {
                execute!(&mut *tx, builder, update);
            }
            tx.commit().await?;
        });
        Ok(())
    }

    pub async fn sweep(&self, files: &dyn Files) -> Result<(), Error> {
        let mut live = Vec::<ObjectId>::new();
        for (_, _, input, output) in self.links().await? {
            live.push(input.into());
            if let Some(id) = output {
                live.push(id.into());
            }
        }
        if !files.reconcile(&live).await?.is_empty() {
            return Err(Error::Integrity);
        }
        Ok(())
    }
}

impl Jobs {
    // Called only under the owner gate, including on idle ticks. Once an
    // expired download drops its read lease, the next tick reclaims the file.
    pub(crate) async fn expire(&self, now: DateTime<Utc>) -> Result<(), Error> {
        self.store.expire(now).await?;
        self.store.sweep(self.files.as_ref()).await
    }
}
