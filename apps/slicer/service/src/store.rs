//! The release opens one writer per installation. A single connection also
//! orders already-dispatched commits against the next read after cancellation.

use chrono::{DateTime, Utc};
use prism3d_contracts::slicer_v1::PlateId;
use sea_query::{Expr, ExprTrait, OnConflict, Order, Query};

use crate::{
    Error,
    model::{JobId, Printer, Record, Server, Upload},
    ports::Owner,
};

// Bound the metadata sweep as well as the queue. Count retained inputs too,
// otherwise a burst of short jobs bypasses the disk budget.
const MAX_PLATES: i64 = 32;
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

mod start;
pub use start::StartError;

impl Store {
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

    pub async fn list(&self, owner: Option<Owner>) -> Result<Vec<Record>, Error> {
        let mut query = Query::select();
        query
            .column("document")
            .from(JOBS)
            .order_by("submitted", Order::Asc)
            .order_by("id", Order::Asc);
        match owner {
            Some(owner) => query.and_where(Expr::col("owner").eq(owner.0)),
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
        let insert = Query::insert()
            .into_table(JOBS)
            .columns(["id", "owner", "submitted", "document"])
            .values_panic([
                id.into(),
                record.authority.owner.0.into(),
                job.submitted.timestamp_micros().into(),
                serde_json::to_string(record)?.into(),
            ])
            .take();
        let mut inputs = Query::insert();
        inputs.into_table(PLATES).columns(["job", "plate", "input"]);
        for upload in uploads {
            inputs.values_panic([id.into(), upload.plate.0.into(), upload.bytes.into()]);
        }
        let plates = Query::select()
            .expr(Expr::col("plate").count())
            .from(PLATES)
            .take();
        backend!(self, |db, builder| {
            let mut tx = db.begin().await?;
            let (used,): (i64,) = fetch!(&mut *tx, builder, plates, fetch_one);
            if used + i64::try_from(job.plates.len()).map_err(|_| Error::Limit)? > MAX_PLATES {
                return Err(Error::Limit);
            }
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
        let update = Query::update()
            .table(JOBS)
            .value("document", serde_json::to_string(record)?)
            .value("expires", job.expires.map(|t| t.timestamp_micros()))
            .and_where(Expr::col("id").eq(id))
            .take();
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
