//! The release opens one writer per installation. A single connection also
//! orders already-dispatched commits against the next read after cancellation.

use std::{path::PathBuf, sync::Arc};

use chrono::{DateTime, Utc};
use prism3d_contracts::slicer_v2::PlateId;
use prism3d_contracts::storage::objects_v1::ObjectId;
use sea_query::{Expr, ExprTrait, OnConflict, Order, Query};
use tokio::sync::OnceCell;
use uuid::Uuid;

use crate::{
    Error,
    model::{JobId, Printer, Record, Server, Source},
    ports::{Access, Owner},
};

const JOBS: &str = "slice_jobs";
const HISTORY: &str = "slice_history";
const PLATES: &str = "slice_plates";
const PREFERENCES: &str = "slice_preferences";
const BROWSER_ENGINES: &str = "slice_browser_engines";

#[derive(Clone)]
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

mod browser;
mod capacity;
mod history;
mod start;
pub(crate) use browser::Enabled;
pub use start::StartError;

/// The release selects a single dedicated store, not a peer's pool.
#[derive(Clone)]
pub enum Database {
    Sqlite(PathBuf),
    Postgres(String),
}

/// One lazy pool per installation, shared by preferences and optional jobs.
pub struct Slicer {
    database: Database,
    pub(crate) access: Arc<dyn Access>,
    pool: OnceCell<Store>,
}

impl Slicer {
    /// Bind the release's database and verified request authority without starting any jobs.
    #[must_use]
    pub fn new(database: Database, access: Arc<dyn Access>) -> Self {
        Self {
            database,
            access,
            pool: OnceCell::new(),
        }
    }

    pub(crate) async fn store(&self) -> Result<&Store, StartError> {
        self.pool
            .get_or_try_init(|| async {
                match &self.database {
                    Database::Sqlite(path) => Store::sqlite(path).await,
                    Database::Postgres(url) => Store::postgres(url).await,
                }
            })
            .await
    }
}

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

    pub async fn insert(
        &self,
        record: &Record,
        uploads: Vec<crate::files::Staged>,
    ) -> Result<(), Error> {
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
        inputs
            .into_table(PLATES)
            .columns(["job", "plate", "input_id"]);
        for upload in uploads {
            inputs.values_panic([
                id.into(),
                upload.plate.id.0.into(),
                Uuid::from(upload.file.publish().object).into(),
            ]);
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
        output: Option<(PlateId, ObjectId)>,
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
            if let Some((plate, object)) = output {
                let write = Query::update()
                    .table(PLATES)
                    .value("output_id", Uuid::from(object))
                    .and_where(Expr::col("job").eq(id))
                    .and_where(Expr::col("plate").eq(plate.0))
                    .and_where(Expr::col("output_id").is_null())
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

    pub async fn object(
        &self,
        job: JobId,
        plate: PlateId,
        column: &'static str,
    ) -> Result<ObjectId, Error> {
        let query = Query::select()
            .column(column)
            .from(PLATES)
            .and_where(Expr::col("job").eq(job.0))
            .and_where(Expr::col("plate").eq(plate.0))
            .take();
        let (object,): (Uuid,) = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_one)
        });
        Ok(object.into())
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
