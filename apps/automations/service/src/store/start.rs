use std::{path::Path, time::Duration};

use prism3d_contracts::{
    snapshot_owner_v2::Module,
    snapshots_v1::{History, SnapshotError},
};
use prism3d_snapshots::{Config, Database, Schema, owner_v2::Participant};
use sea_query::{Expr, ExprTrait, Query, SelectStatement};
use sqlx::{
    ConnectOptions, Connection,
    migrate::Migrator,
    postgres::PgPoolOptions,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};
use uuid::Uuid;

use super::{ACTIONS, Pool, RECEIPTS, RULES, Store};

const OWNER: &str = "automation_owner";
const TABLES: &[&str] = &[
    "_sqlx_migrations",
    OWNER,
    RULES,
    super::REVISIONS,
    RECEIPTS,
    ACTIONS,
    super::RETIRED,
];
static SQLITE: Migrator = sqlx::migrate!("./migrations/sqlite");
static POSTGRES: Migrator = sqlx::migrate!("./migrations/postgres");
// Bound contention with an unresponsive owner, like Observations.
const WAIT: Duration = Duration::from_secs(5);

/// Startup failures are never authorization to open a replacement history.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("an explicit PostgreSQL database is required")]
    PostgresUrl,
    #[error("cannot open automation database")]
    Database(#[from] sqlx::Error),
    #[error("cannot migrate automation database")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("expected a dedicated automation database")]
    NotDedicated,
    #[error("automation history differs from deployment evidence")]
    Diverged,
    #[error("cannot establish deployment custody")]
    Custody(#[source] prism3d_contracts::automations_v1::Error),
}

pub(super) fn lineage() -> SelectStatement {
    Query::select()
        .columns(["installation", "timeline"])
        .from(OWNER)
        .take()
}

pub(super) fn identity(history: History) -> (Uuid, Uuid) {
    (history.installation.into(), history.timeline.into())
}

fn fresh(objects: Vec<(String,)>) -> Result<bool, StartError> {
    if objects.is_empty() {
        return Ok(true);
    }
    // The UUID-only retirement ledger is added by migration 4. Do not
    // mistake its absence on an earlier dedicated owner for a foreign DB.
    let before_editor = !objects.iter().any(|(name,)| name == super::RETIRED);
    if objects.len() + usize::from(before_editor) != TABLES.len()
        || objects
            .iter()
            .any(|(name,)| !TABLES.contains(&name.as_str()))
    {
        return Err(StartError::NotDedicated);
    }
    Ok(false)
}

impl Store {
    pub async fn sqlite(path: &Path, history: History) -> Result<Self, StartError> {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(WAIT);
        // Reject another owner's file before changing journal mode.
        let mut conn = options.connect().await?;
        let objects = Query::select()
            .expr(Expr::cust("CASE WHEN type = 'table' THEN name ELSE '' END"))
            .from("sqlite_schema")
            .and_where(Expr::col("type").is_in(["table", "view", "trigger"]))
            .and_where(Expr::col("name").is_not_in(["sqlite_stat1", "sqlite_stat4"]))
            .take();
        let new = fresh(fetch!(
            &mut conn,
            || sea_query::SqliteQueryBuilder,
            objects,
            fetch_all
        ))?;
        drop(conn);
        let pool = SqlitePoolOptions::new()
            .acquire_timeout(WAIT)
            .connect_with(options.journal_mode(SqliteJournalMode::Wal))
            .await?;
        Self::admit(Pool::Sqlite(pool), &SQLITE, history, new).await
    }

    pub async fn postgres(url: &str, history: History) -> Result<Self, StartError> {
        if !url::Url::parse(url).is_ok_and(|url| {
            matches!(url.scheme(), "postgres" | "postgresql")
                && url.has_authority()
                && !url.path().trim_matches('/').is_empty()
                && !url.query_pairs().any(|(key, _)| key == "dbname")
        }) {
            return Err(StartError::PostgresUrl);
        }
        let pool = PgPoolOptions::new()
            .acquire_timeout(WAIT)
            .connect_with(
                url.parse::<sqlx::postgres::PgConnectOptions>()?
                    .options([("statement_timeout", "5s")]),
            )
            .await?;
        let mut conn = pool.acquire().await?;
        let dialect = || sea_query::PostgresQueryBuilder;
        let schema = Query::select()
            .expr(Expr::cust("current_schema()::text"))
            .take();
        let (name,): (String,) = fetch!(conn, dialect, schema, fetch_one);
        if name != "public" {
            return Err(StartError::NotDedicated);
        }
        let objects = Query::select()
            .expr(Expr::cust("case when relkind = 'r' and relnamespace = 'public'::regnamespace then relname::text else '' end"))
            .from(("pg_catalog", "pg_class"))
            .and_where(Expr::cust("relnamespace <> 'information_schema'::regnamespace and not starts_with(relnamespace::regnamespace::text, 'pg_')"))
            .and_where(Expr::cust("relkind in ('r','p','f','m','v','S')")).take();
        let new = fresh(fetch!(conn, dialect, objects, fetch_all))?;
        drop(conn);
        Self::admit(Pool::Postgres(pool), &POSTGRES, history, new).await
    }

    async fn admit(
        pool: Pool,
        migrations: &Migrator,
        history: History,
        new: bool,
    ) -> Result<Self, StartError> {
        let (installation, timeline) = identity(history);
        backend!(&pool, |db, dialect| {
            let mut conn = db.acquire().await?;
            conn.close_on_drop();
            let mut tx = conn.begin().await?;
            migrations.run(&mut *tx).await?;
            if new {
                let insert = Query::insert()
                    .into_table(OWNER)
                    .columns(["singleton", "installation", "timeline"])
                    .values_panic([1.into(), installation.into(), timeline.into()])
                    .take();
                execute!(tx, dialect, insert);
            }
            let saved: Option<(Uuid, Uuid)> = fetch!(tx, dialect, lineage(), fetch_optional);
            if saved != Some((installation, timeline)) {
                return Err(StartError::Diverged);
            }
            tx.commit().await?;
        });
        Ok(Self { pool, history })
    }

    pub fn snapshot(&self, config: Config) -> Participant {
        let history = self.history;
        let database = match &self.pool {
            Pool::Sqlite(pool) => Database::sqlite(pool, &SQLITE),
            Pool::Postgres(pool) => Database::postgres(pool, &POSTGRES),
        };
        let schema = Schema {
            module: Module::Automations,
            tables: TABLES,
            sequences: &[],
            inventory: Some(Box::new(move |view| Box::pin(inventory(view, history)))),
        };
        database.participant_v2(config, schema, history)
    }
}

async fn inventory(
    mut view: prism3d_snapshots::View<'_>,
    history: History,
) -> Result<Vec<prism3d_contracts::storage::objects_v1::ObjectRef>, SnapshotError> {
    if view.all::<(Uuid, Uuid)>(lineage()).await? != [identity(history)] {
        return Err(SnapshotError::Diverged);
    }
    // No managed bytes: all receipts are inline at this cut.
    Ok(Vec::new())
}
