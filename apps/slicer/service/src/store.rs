//! The release opens one writer per installation. A single connection also
//! orders already-dispatched commits against the next read after cancellation.

use chrono::{DateTime, Utc};
use prism3d_contracts::slicer_v2::{Failure, Output, PlateId, Read, Stream};
use sea_query::{Expr, ExprTrait, OnConflict, Order, Query};

use crate::{
    Download, Error,
    model::{Checksum, JobId, PlateStatus, Printer, Record, Server, Source, Upload},
    ports::Owner,
};

const JOBS: &str = "slice_jobs";
const PLATES: &str = "slice_plates";
const PREFERENCES: &str = "slice_preferences";

pub(crate) enum Store {
    Sqlite(sqlx::SqlitePool),
    Postgres(sqlx::PgPool),
}

macro_rules! backend {
    ($pool:expr, |$db:ident, $builder:ident| $body:block) => {
        match $pool {
            Store::Sqlite($db) => {
                let $builder = || sea_query::SqliteQueryBuilder;
                $body
            }
            Store::Postgres($db) => {
                let $builder = || sea_query::PostgresQueryBuilder;
                $body
            }
        }
    };
}

macro_rules! fetch {
    ($conn:expr, $builder:expr, $query:expr, $method:ident) => {{
        use sea_query_sqlx::SqlxBinder;
        let (sql, args) = $query.build_sqlx(($builder)());
        sqlx::query_as_with(sqlx::AssertSqlSafe(sql), args)
            .$method($conn)
            .await?
    }};
}

macro_rules! execute {
    ($conn:expr, $builder:expr, $query:expr) => {{
        use sea_query_sqlx::SqlxBinder;
        let (sql, args) = $query.build_sqlx(($builder)());
        sqlx::query_with(sqlx::AssertSqlSafe(sql), args)
            .execute($conn)
            .await?
            .rows_affected()
    }};
}

mod capacity;
mod start;
pub use start::StartError;

/// Only the job store can construct an input after checking its identity.
pub struct VerifiedInput(std::io::Cursor<Vec<u8>>);

impl Stream for VerifiedInput {
    fn read<'a>(&'a mut self, buffer: &'a mut [u8]) -> Read<'a> {
        Box::pin(
            async move { std::io::Read::read(&mut self.0, buffer).or(Err(Failure::InvalidInput)) },
        )
    }
}

impl Store {
    pub async fn input(&self, id: JobId, plate: &PlateStatus) -> Result<VerifiedInput, Failure> {
        let bytes = self
            .bytes(id, plate.id, "input")
            .await
            .or(Err(Failure::InvalidInput))?;
        if u64::try_from(bytes.len()) != Ok(plate.input_bytes)
            || Checksum::of(&bytes) != plate.checksum
        {
            return Err(Failure::InvalidInput);
        }
        Ok(VerifiedInput(std::io::Cursor::new(bytes)))
    }

    pub async fn receive(mut output: Output) -> Result<Download, Failure> {
        let size = usize::try_from(output.size).or(Err(Failure::Limit))?;
        if size > crate::model::OUTPUT_BYTES {
            return Err(Failure::Limit);
        }
        let mut bytes = Vec::with_capacity(size);
        let mut block = vec![0; 64 * 1024];
        loop {
            let n = output.stream.read(&mut block).await?;
            if n == 0 {
                break;
            }
            if n > size - bytes.len() {
                return Err(Failure::InvalidOutput);
            }
            bytes.extend_from_slice(block.get(..n).ok_or(Failure::InvalidOutput)?);
        }
        if bytes.len() != size || bytes.is_empty() {
            return Err(Failure::InvalidOutput);
        }
        Ok(Download {
            summary: output.summary,
            bytes,
        })
    }

    pub async fn find(&self, id: JobId) -> Result<Option<Record>, Error> {
        let query = Query::select()
            .column("document")
            .from(JOBS)
            .and_where(Expr::col("id").eq(id.0))
            .take();
        let row: Option<(String,)> = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_optional)
        });
        row.map(|(doc,)| Ok(serde_json::from_str(&doc)?))
            .transpose()
    }

    pub async fn list(&self, file: Option<(Owner, Source)>) -> Result<Vec<Record>, Error> {
        let mut query = Query::select();
        query
            .column("document")
            .from(JOBS)
            .order_by("position", Order::Asc);
        match file {
            Some((owner, source)) => query
                .and_where(Expr::col("owner").eq(owner.0))
                .and_where(Expr::col("file_key").eq(source.file_key())),
            None => query.and_where(Expr::col("expires").is_null()).limit(1),
        };
        let rows: Vec<(String,)> = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_all)
        });
        rows.into_iter()
            .map(|(doc,)| Ok(serde_json::from_str(&doc)?))
            .collect()
    }

    pub async fn expire(&self, now: DateTime<Utc>) -> Result<(), Error> {
        let query = Query::delete()
            .from_table(JOBS)
            .and_where(Expr::col("expires").lte(now.timestamp_micros()))
            .take();
        backend!(self, |db, builder| {
            execute!(db, builder, query);
        });
        Ok(())
    }

    pub async fn insert(&self, record: &Record, uploads: Vec<Upload>) -> Result<(), Error> {
        let job = &record.job;
        let id = job.request.id.0;
        let document = serde_json::to_string(record)?;
        let (pending, retained) = capacity::charge(job, document.len())?;
        let position = self.admit(None, pending, retained).await?;
        let insert = Query::insert()
            .into_table(JOBS)
            .columns([
                "id", "owner", "file_key", "position", "pending", "retained", "document",
            ])
            .values_panic([
                id.into(),
                record.owner.0.into(),
                job.request.source.file_key().into(),
                position.into(),
                pending.into(),
                retained.into(),
                document.into(),
            ])
            .take();
        let mut inputs = Query::insert();
        inputs.into_table(PLATES).columns(["job", "plate", "input"]);
        for upload in uploads {
            inputs.values_panic([id.into(), upload.plate.0.into(), upload.bytes.into()]);
        }
        backend!(self, |db, builder| {
            let mut tx = db.begin().await?;
            execute!(&mut *tx, builder, insert);
            execute!(&mut *tx, builder, inputs);
            tx.commit().await?;
        });
        Ok(())
    }

    pub async fn update(
        &self,
        record: &Record,
        output: Option<(PlateId, Vec<u8>)>,
    ) -> Result<(), Error> {
        let job = &record.job;
        let id = job.request.id.0;
        let update = capacity::update(record)?;
        let older = if let Some((plate, _)) = &output {
            self.superseded(record, *plate).await?
        } else {
            Vec::new()
        };
        backend!(self, |db, builder| {
            let mut tx = db.begin().await?;
            if execute!(&mut *tx, builder, update) != 1 {
                return Err(Error::Missing);
            }
            if let Some((plate, bytes)) = output {
                let write = Query::update()
                    .table(PLATES)
                    .value("output", bytes)
                    .and_where(Expr::col("job").eq(id))
                    .and_where(Expr::col("plate").eq(plate.0))
                    .and_where(Expr::col("output").is_null())
                    .take();
                if execute!(&mut *tx, builder, write) != 1 {
                    return Err(Error::Conflict);
                }
                for (previous, revision) in older {
                    let release = Query::delete()
                        .from_table(PLATES)
                        .and_where(Expr::col("job").eq(previous.0))
                        .and_where(Expr::col("plate").eq(plate.0))
                        .take();
                    execute!(&mut *tx, builder, release);
                    execute!(&mut *tx, builder, revision);
                }
            }
            tx.commit().await?;
        });
        Ok(())
    }

    pub async fn bytes(
        &self,
        job: JobId,
        plate: PlateId,
        column: &'static str,
    ) -> Result<Vec<u8>, Error> {
        let query = Query::select()
            .column(column)
            .from(PLATES)
            .and_where(Expr::col("job").eq(job.0))
            .and_where(Expr::col("plate").eq(plate.0))
            .take();
        let (bytes,): (Vec<u8>,) = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_one)
        });
        Ok(bytes)
    }

    pub async fn preferred(&self, printer: &Printer) -> Result<Server, Error> {
        let query = Query::select()
            .column("server")
            .from(PREFERENCES)
            .and_where(Expr::col("target").eq(key(printer)?))
            .take();
        let row: Option<(String,)> = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_optional)
        });
        match row {
            Some((server,)) => Ok(serde_json::from_str(&server)?),
            None => Ok(Server::default_for(printer.target.maker)),
        }
    }

    pub async fn prefer(&self, printer: &Printer, server: Server) -> Result<(), Error> {
        let write = Query::insert()
            .into_table(PREFERENCES)
            .columns(["target", "server"])
            .values_panic([key(printer)?.into(), serde_json::to_string(&server)?.into()])
            .on_conflict(
                OnConflict::column("target")
                    .update_column("server")
                    .to_owned(),
            )
            .take();
        backend!(self, |db, builder| {
            execute!(db, builder, write);
        });
        Ok(())
    }
}

fn key(printer: &Printer) -> Result<String, Error> {
    Ok(match printer.connected {
        Some(id) => id.0.to_string(),
        None => serde_json::to_string(&(printer.target.maker, &printer.target.model))?,
    })
}
