use std::{path::Path, time::Duration};

use sea_query::{Expr, ExprTrait, Query};
use sqlx::{
    ConnectOptions,
    migrate::Migrate,
    postgres::{PgConnectOptions, PgPoolOptions},
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};

use super::{BROWSER_ENGINES, HISTORY, JOBS, PLATES, PREFERENCES, Store};

// As with the other owners, bound contention and fail closed instead of switching stores.
const WAIT: Duration = Duration::from_secs(5);

/// Only a dedicated local SQLite file or named PostgreSQL database can be used.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("could not open the Slicer database")]
    Database(#[from] sqlx::Error),
    #[error("could not migrate the Slicer database")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("expected a dedicated Slicer database")]
    NotDedicated,
    #[error("invalid Slicer database configuration")]
    Configuration,
    #[error("could not verify Slicer history or private temporary storage")]
    Temporary,
    #[error("server slicing needs local temporary storage with block preallocation")]
    Preallocation,
}

async fn dedicated(conn: &mut impl Migrate, tables: &[(String,)]) -> Result<(), StartError> {
    const MIGRATIONS: &str = "_sqlx_migrations";
    // SQLx commits its own table before 0001. Resume only if no migration was
    // recorded: a history without its application tables is a damaged store.
    if matches!(tables, [(name,)] if name == MIGRATIONS)
        && conn.list_applied_migrations(MIGRATIONS).await?.is_empty()
    {
        return Ok(());
    }
    let expected = [MIGRATIONS, HISTORY, JOBS, PLATES, PREFERENCES];
    let mut names: std::collections::BTreeSet<_> =
        tables.iter().map(|(name,)| name.as_str()).collect();
    names.remove(BROWSER_ENGINES);
    if tables.is_empty() || names == expected.into() {
        Ok(())
    } else {
        Err(StartError::NotDedicated)
    }
}

impl Store {
    pub async fn sqlite(path: &Path) -> Result<Self, StartError> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(WAIT);
        let mut conn = options.connect().await?;
        let objects = Query::select()
            .expr(Expr::cust("CASE WHEN type = 'table' THEN name ELSE '' END"))
            .from("sqlite_schema")
            .and_where(Expr::col("type").is_in(["table", "view", "trigger"]))
            .and_where(Expr::col("name").is_not_in(["sqlite_stat1", "sqlite_stat4"]))
            .take();
        let tables = fetch!(
            &mut conn,
            || sea_query::SqliteQueryBuilder,
            objects,
            fetch_all
        );
        dedicated(&mut conn, &tables).await?;
        drop(conn);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(WAIT)
            .connect_with(options.journal_mode(SqliteJournalMode::Wal))
            .await?;
        let mode = Query::select()
            .column("journal_mode")
            .from("pragma_journal_mode")
            .take();
        let (journal,): (String,) =
            fetch!(&pool, || sea_query::SqliteQueryBuilder, mode, fetch_one);
        if journal != "wal" {
            return Err(StartError::Configuration);
        }
        sqlx::migrate!("./migrations/sqlite").run(&pool).await?;
        Ok(Self::Sqlite(pool))
    }

    pub async fn postgres(url: &str) -> Result<Self, StartError> {
        if !url::Url::parse(url).is_ok_and(|url| {
            matches!(url.scheme(), "postgres" | "postgresql")
                && url.has_authority()
                && !url.path().trim_matches('/').is_empty()
                && !url.query_pairs().any(|(key, _)| key == "dbname")
        }) {
            return Err(StartError::Configuration);
        }
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(WAIT)
            .connect_with(
                url.parse::<PgConnectOptions>()?
                    .options([("statement_timeout", "5s")]),
            )
            .await?;
        let builder = || sea_query::PostgresQueryBuilder;
        let schema = Query::select()
            .expr(Expr::cust("current_schema()::text"))
            .take();
        let (name,): (String,) = fetch!(&pool, builder, schema, fetch_one);
        if name != "public" {
            return Err(StartError::NotDedicated);
        }
        let objects = Query::select()
            .expr(Expr::cust("CASE WHEN relkind = 'r' AND relnamespace = 'public'::regnamespace THEN relname::text ELSE '' END"))
            .from(("pg_catalog", "pg_class"))
            .and_where(Expr::cust("relnamespace <> 'information_schema'::regnamespace AND NOT starts_with(relnamespace::regnamespace::text, 'pg_')"))
            .and_where(Expr::cust("relkind IN ('r','p','f','m','v','S')")).take();
        let tables = fetch!(&pool, builder, objects, fetch_all);
        dedicated(&mut *pool.acquire().await?, &tables).await?;
        sqlx::migrate!("./migrations/postgres").run(&pool).await?;
        Ok(Self::Postgres(pool))
    }
}
