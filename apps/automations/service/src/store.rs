//! A token orders edits and progress, including writers cancelled during
//! commit. No database transaction spans a peer call or notification.

use std::{collections::HashMap, num::NonZeroU64};

use prism3d_contracts::{
    automations_v1::{Error, Fact, Revision, RuleId, Run},
    snapshots_v1::History,
};
use sea_query::{Expr, ExprTrait, OnConflict, Order, Query};
use uuid::Uuid;

use crate::evaluate::State;

// Bound a complete workshop sweep and the corresponding local lock registry.
const MAX_RULES: i64 = 64;
const RULES: &str = "automation_rules";
const REVISIONS: &str = "automation_revisions";
const RECEIPTS: &str = "automation_receipts";
const ACTIONS: &str = "automation_actions";

enum Pool {
    Sqlite(sqlx::SqlitePool),
    Postgres(sqlx::PgPool),
}

pub(crate) struct Store {
    pool: Pool,
    history: History,
}

pub(crate) struct Row {
    pub token: Option<Uuid>,
    pub state: State,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Failure {
    #[error("automation store refused the operation")]
    Api(#[from] Error),
    #[error("automation database operation failed")]
    Database(#[from] sqlx::Error),
    #[error("invalid rule record")]
    Encoding(#[from] serde_json::Error),
    #[error("invalid revision")]
    Revision(#[from] std::num::ParseIntError),
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Api(error) => error,
            Failure::Database(_) | Failure::Encoding(_) | Failure::Revision(_) => Error::Store,
        }
    }
}

macro_rules! backend {
    ($pool:expr, |$db:ident, $dialect:ident| $body:block) => {
        match $pool {
            Pool::Sqlite($db) => {
                let $dialect = || sea_query::SqliteQueryBuilder;
                $body
            }
            Pool::Postgres($db) => {
                let $dialect = || sea_query::PostgresQueryBuilder;
                $body
            }
        }
    };
}

macro_rules! fetch {
    ($conn:expr, $dialect:expr, $statement:expr, $method:ident) => {{
        use sea_query_sqlx::SqlxBinder;
        let (sql, args) = $statement.build_sqlx($dialect());
        sqlx::query_as_with(sqlx::AssertSqlSafe(sql), args)
            .$method(&mut *$conn)
            .await?
    }};
}

macro_rules! execute {
    ($conn:expr, $dialect:expr, $statement:expr) => {{
        use sea_query_sqlx::SqlxBinder;
        let (sql, args) = $statement.build_sqlx($dialect());
        sqlx::query_with(sqlx::AssertSqlSafe(sql), args)
            .execute(&mut *$conn)
            .await?
            .rows_affected()
    }};
}

mod start;
pub use start::StartError;

#[derive(Clone, Copy)]
pub(crate) enum Journal {
    None,
    Revision(Option<Revision>),
    Start(Run),
    Finish(Run),
}

impl Store {
    pub async fn list(&self) -> Result<Vec<Row>, Failure> {
        let records: Vec<(Uuid, Uuid, String)> = backend!(&self.pool, |db, dialect| {
            let mut tx = db.begin_with(self.pool.reader()).await?;
            let history: (Uuid, Uuid) = fetch!(tx, dialect, start::lineage(), fetch_one);
            self.verify(history)?;
            let query = Query::select()
                .columns(["id", "token", "document"])
                .from(RULES)
                .order_by("id", Order::Asc)
                .take();
            fetch!(tx, dialect, query, fetch_all)
        });
        records
            .into_iter()
            .map(|(id, token, json)| decode(RuleId(id), token, &json))
            .collect()
    }

    pub async fn get(&self, id: RuleId) -> Result<Option<Row>, Failure> {
        let record: Option<(Uuid, String)> = backend!(&self.pool, |db, dialect| {
            let mut tx = db.begin_with(self.pool.reader()).await?;
            let history: (Uuid, Uuid) = fetch!(tx, dialect, start::lineage(), fetch_one);
            self.verify(history)?;
            let query = Query::select()
                .columns(["token", "document"])
                .from(RULES)
                .and_where(Expr::col("id").eq(id.0))
                .take();
            fetch!(tx, dialect, query, fetch_optional)
        });
        record
            .map(|(token, json)| decode(id, token, &json))
            .transpose()
    }

    // Read before evaluation. The row token must still match at commit,
    // so a concurrent advance cannot make these receipts stale.
    pub async fn known(
        &self,
        row: &Row,
        facts: &[Fact],
    ) -> Result<HashMap<Uuid, NonZeroU64>, Failure> {
        let query = Query::select()
            .columns(["fact", "highest"])
            .from(RECEIPTS)
            .and_where(Expr::col("revision").eq(row.state.status.revision.0))
            .and_where(Expr::col("fact").is_in(facts.iter().map(|fact| fact.id.0)))
            .take();
        let records: Vec<(Uuid, String)> = backend!(&self.pool, |db, dialect| {
            let mut conn = db.acquire().await?;
            fetch!(conn, dialect, query, fetch_all)
        });
        records
            .into_iter()
            .map(|(id, revision)| Ok((id, revision.parse()?)))
            .collect()
    }

    fn verify(&self, saved: (Uuid, Uuid)) -> Result<(), Error> {
        if saved != start::identity(self.history) {
            return Err(Error::Store);
        }
        Ok(())
    }

    pub async fn commit(
        &self,
        row: &mut Row,
        facts: &[Fact],
        entry: Journal,
    ) -> Result<(), Failure> {
        let token = Uuid::new_v4();
        let status = row.state.status;
        let document = serde_json::to_string(&row.state)?;
        let (begin, lineage) = self.pool.writer();
        let journal = receipts(status.revision.0, facts)
            .into_iter()
            .chain(journal_entry(&row.state, entry)?);
        backend!(&self.pool, |db, dialect| {
            let mut tx = db.begin_with(begin).await?;
            let history: (Uuid, Uuid) = fetch!(tx, dialect, lineage, fetch_one);
            self.verify(history)?;
            if let Some(previous) = row.token {
                let update = Query::update()
                    .table(RULES)
                    .values([("document", document.into()), ("token", token.into())])
                    .and_where(Expr::col("id").eq(status.id.0))
                    .and_where(Expr::col("token").eq(previous))
                    .take();
                ensure_updated(execute!(tx, dialect, update))?;
            } else {
                let count = Query::select()
                    .expr(Expr::col("id").count())
                    .from(RULES)
                    .take();
                let (size,): (i64,) = fetch!(tx, dialect, count, fetch_one);
                if size >= MAX_RULES {
                    return Err(Error::Limit.into());
                }
                let insert = Query::insert()
                    .into_table(RULES)
                    .columns(["id", "token", "document"])
                    .values_panic([status.id.0.into(), token.into(), document.into()])
                    .on_conflict(OnConflict::column("id").do_nothing().to_owned())
                    .take();
                ensure_updated(execute!(tx, dialect, insert))?;
            }
            for record in journal {
                execute!(tx, dialect, record);
            }
            tx.commit().await?;
        });
        row.token = Some(token);
        Ok(())
    }
}

impl Pool {
    fn reader(&self) -> &'static str {
        match self {
            Pool::Sqlite(_) => "BEGIN",
            Pool::Postgres(_) => "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        }
    }

    fn writer(&self) -> (&'static str, sea_query::SelectStatement) {
        let mut lineage = start::lineage();
        match self {
            Pool::Sqlite(_) => ("BEGIN IMMEDIATE", lineage),
            Pool::Postgres(_) => {
                lineage.lock_exclusive();
                ("BEGIN", lineage)
            }
        }
    }
}

fn ensure_updated(count: u64) -> Result<(), Error> {
    if count == 1 {
        Ok(())
    } else {
        Err(Error::Conflict)
    }
}

fn receipts(revision: Uuid, facts: &[Fact]) -> Option<sea_query::InsertStatement> {
    if facts.is_empty() {
        return None;
    }
    let mut insert = Query::insert();
    insert
        .into_table(RECEIPTS)
        .columns(["revision", "fact", "highest"])
        .on_conflict(
            OnConflict::columns(["revision", "fact"])
                .update_column("highest")
                .to_owned(),
        );
    for fact in facts {
        insert.values_panic([
            revision.into(),
            fact.id.0.into(),
            fact.revision.to_string().into(),
        ]);
    }
    Some(insert)
}

fn journal_entry(
    state: &State,
    entry: Journal,
) -> Result<Option<sea_query::InsertStatement>, Failure> {
    let id = state.status.id;
    let run = match entry {
        Journal::None => return Ok(None),
        Journal::Revision(previous) => {
            let body = serde_json::to_string(&(
                state.status.rule,
                state.authority,
                state.enabled_at,
                state.checkpoint,
            ))?;
            return Ok(Some(
                Query::insert()
                    .into_table(REVISIONS)
                    .columns(["revision", "rule", "previous", "document"])
                    .values_panic([
                        state.status.revision.0.into(),
                        id.0.into(),
                        previous.map(|rev| rev.0).into(),
                        body.into(),
                    ])
                    .take(),
            ));
        }
        Journal::Start(run) | Journal::Finish(run) => run,
    };
    let action = run.delivery.ok_or(Error::Store)?.action;
    let mut insert = Query::insert();
    insert
        .into_table(ACTIONS)
        .columns(["action", "rule", "document"])
        .values_panic([
            action.0.into(),
            id.0.into(),
            serde_json::to_string(&run)?.into(),
        ]);
    if matches!(entry, Journal::Finish(_)) {
        insert.on_conflict(
            OnConflict::column("action")
                .update_column("document")
                .to_owned(),
        );
    }
    Ok(Some(insert))
}

fn decode(id: RuleId, token: Uuid, json: &str) -> Result<Row, Failure> {
    let state: State = serde_json::from_str(json)?;
    if state.status.id != id {
        return Err(Error::Store.into());
    }
    Ok(Row {
        token: Some(token),
        state,
    })
}
