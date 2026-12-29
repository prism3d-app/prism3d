use sea_query::{Expr, ExprTrait, OnConflict, Query, SqliteQueryBuilder};
use sea_query_sqlx::SqlxBinder;
use sqlx::migrate::Migrator;
use sqlx::types::Json;
use sqlx::{AssertSqlSafe, Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

use super::super::request::APPROVAL_WINDOW;
use super::ceremony::store::{clear, expire_ceremonies};
use super::{
    ApprovalRequest, Binding, BrokerAction, BrokerAssertion, BrokerAttempt, BrokerOutcome,
    BrokerStoreError, RegisteredWorkshop, RequestId, ResultId, ServerTime,
};

const REQUESTS: &str = "approval_requests";
const REPLAYS: &str = "approval_replays";
const BROKER_APPLICATION_ID: i64 = 0x5033_4944; // P3ID
static MIGRATIONS: Migrator = sqlx::migrate!("broker-migrations/sqlite");

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type)]
#[sqlx(rename_all = "snake_case")]
pub(super) enum State {
    Pending,
    Confirmed,
    Cancelled,
    Acknowledged,
}

impl State {
    fn database_value(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Confirmed => "confirmed",
            Self::Cancelled => "cancelled",
            Self::Acknowledged => "acknowledged",
        }
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Row {
    pub binding: Json<Binding>,
    pub state: State,
    expires_at: i64,
    result_id: Option<Uuid>,
    assertion: Option<String>,
}

impl Row {
    pub(super) fn deadline(&self) -> Result<ServerTime, BrokerStoreError> {
        Ok(ServerTime::from_unix_seconds(u64::try_from(
            self.expires_at,
        )?))
    }
}

pub(super) type Write<'a> = Transaction<'a, Sqlite>;

pub(super) async fn initialize(pool: &SqlitePool) -> Result<(), BrokerStoreError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if !file_backed(&mut tx).await? {
        return Err(BrokerStoreError::DatabaseOwner);
    }
    match application_id(&mut tx).await? {
        BROKER_APPLICATION_ID => (),
        0 if empty(&mut tx).await? => (),
        _ => return Err(BrokerStoreError::DatabaseOwner),
    }
    // Hold the writer while SQLx validates/applies migrations and commits the owner marker.
    MIGRATIONS.run(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

async fn file_backed(tx: &mut Write<'_>) -> sqlx::Result<bool> {
    let query = Query::select()
        .column("file")
        .from("pragma_database_list")
        .and_where(Expr::col("name").eq("main"))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    let file: String = sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?;
    Ok(!file.is_empty())
}

async fn application_id(tx: &mut Write<'_>) -> sqlx::Result<i64> {
    let query = Query::select()
        .column("application_id")
        .from("pragma_application_id")
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await
}

async fn empty(tx: &mut Write<'_>) -> sqlx::Result<bool> {
    let query = Query::select()
        .column("name")
        .from("sqlite_schema")
        .limit(1)
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    let found: Option<String> = sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(found.is_none())
}

pub(super) async fn register(
    tx: &mut Write<'_>,
    workshop: &RegisteredWorkshop,
    request: &ApprovalRequest,
    now: ServerTime,
) -> Result<(), BrokerStoreError> {
    let ends = request.expires_at();
    let binding = registration_binding(workshop, request, now)?;
    expire_ceremonies(tx, now).await?;
    let query = Query::insert()
        .into_table(REQUESTS)
        .columns([
            "id",
            "installation",
            "origin",
            "binding",
            "expires_at",
            "state",
        ])
        .values_panic([
            request.id().uuid().into(),
            workshop.installation.uuid().into(),
            workshop.origin.as_str().into(),
            serde_json::to_value(&binding)?.into(),
            db_time(ends)?.into(),
            State::Pending.database_value().into(),
        ])
        .on_conflict(OnConflict::column("id").do_nothing().to_owned())
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    let changed = sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    if changed.rows_affected() != 0 {
        return Ok(());
    }
    let existing = find(tx, workshop, request.id(), now)
        .await?
        .ok_or(BrokerStoreError::Unavailable)?;
    if matches!(existing.state, State::Pending | State::Confirmed)
        && existing.binding.0 == binding
        && existing.deadline()? == ends
    {
        Ok(())
    } else {
        Err(BrokerStoreError::Unavailable)
    }
}

fn registration_binding(
    workshop: &RegisteredWorkshop,
    request: &ApprovalRequest,
    now: ServerTime,
) -> Result<Binding, BrokerStoreError> {
    if request.installation() != workshop.installation
        || request.origin() != &workshop.origin
        || request.expires_at() <= now
        || request.expires_at() > now.after(APPROVAL_WINDOW)
    {
        return Err(BrokerStoreError::Unavailable);
    }
    Ok(Binding {
        nonce: request.nonce(),
        purpose: request.purpose(),
    })
}

pub(super) async fn find(
    tx: &mut Write<'_>,
    workshop: &RegisteredWorkshop,
    request: RequestId,
    now: ServerTime,
) -> Result<Option<Row>, BrokerStoreError> {
    let query = Query::select()
        .from(REQUESTS)
        .columns(["binding", "state", "expires_at", "result_id", "assertion"])
        .and_where(Expr::col("id").eq(request.uuid()))
        .and_where(Expr::col("installation").eq(workshop.installation.uuid()))
        .and_where(Expr::col("origin").eq(workshop.origin.as_str()))
        .and_where(Expr::col("expires_at").gt(db_time(now)?))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    Ok(sqlx::query_as_with(AssertSqlSafe(sql), args)
        .fetch_optional(&mut **tx)
        .await?)
}

pub(super) async fn confirm(
    tx: &mut Write<'_>,
    request: RequestId,
    result: ResultId,
    assertion: String,
) -> Result<(), BrokerStoreError> {
    transition(
        tx,
        request,
        State::Confirmed,
        Some(result.0),
        Some(assertion),
    )
    .await
}

pub(super) async fn claim(
    tx: &mut Write<'_>,
    attempt: &BrokerAttempt<'_>,
    now: ServerTime,
) -> Result<(), BrokerStoreError> {
    // Expired client assertions are rejected before this call, so their markers can be dropped.
    let expired = Query::delete()
        .from_table(REPLAYS)
        .and_where(Expr::col("expires_at").lte(db_time(now)?))
        .take();
    let (sql, args) = expired.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;

    let insert = Query::insert()
        .into_table(REPLAYS)
        .columns(["installation", "assertion_id", "expires_at"])
        .values_panic([
            attempt.workshop.installation.uuid().into(),
            attempt.assertion_id.into(),
            db_time(attempt.expires_at)?.into(),
        ])
        .on_conflict(
            OnConflict::columns(["installation", "assertion_id"])
                .do_nothing()
                .to_owned(),
        )
        .take();
    let (sql, args) = insert.build_sqlx(SqliteQueryBuilder);
    let result = sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    if result.rows_affected() == 0 {
        Err(BrokerStoreError::Replay)
    } else {
        Ok(())
    }
}

pub(super) async fn act(
    tx: &mut Write<'_>,
    attempt: &BrokerAttempt<'_>,
    now: ServerTime,
) -> Result<Option<BrokerOutcome>, BrokerStoreError> {
    let Some(row) = find(tx, attempt.workshop, attempt.request, now).await? else {
        return Ok(None);
    };
    if attempt.expires_at > row.deadline()? {
        return Ok(None);
    }
    match attempt.action {
        BrokerAction::Poll => Ok(poll(row)),
        BrokerAction::Cancel => cancel(tx, attempt.request, row.state).await,
        BrokerAction::Acknowledge(result) => acknowledge(tx, attempt.request, row, result).await,
    }
}

fn poll(row: Row) -> Option<BrokerOutcome> {
    match row.state {
        State::Pending => Some(BrokerOutcome::Pending),
        State::Confirmed => row
            .assertion
            .map(|jwt| BrokerOutcome::Approved(BrokerAssertion(jwt))),
        State::Cancelled | State::Acknowledged => None,
    }
}

async fn cancel(
    tx: &mut Write<'_>,
    request: RequestId,
    state: State,
) -> Result<Option<BrokerOutcome>, BrokerStoreError> {
    match state {
        State::Pending | State::Confirmed => {
            transition(tx, request, State::Cancelled, None, None).await?
        }
        State::Cancelled => (),
        State::Acknowledged => return Ok(None),
    }
    Ok(Some(BrokerOutcome::Cancelled))
}

async fn acknowledge(
    tx: &mut Write<'_>,
    request: RequestId,
    row: Row,
    result: ResultId,
) -> Result<Option<BrokerOutcome>, BrokerStoreError> {
    if row.result_id != Some(result.0) {
        return Ok(None);
    }
    match row.state {
        State::Confirmed => {
            transition(tx, request, State::Acknowledged, Some(result.0), None).await?
        }
        State::Acknowledged => (),
        State::Pending | State::Cancelled => return Ok(None),
    }
    Ok(Some(BrokerOutcome::Acknowledged))
}

async fn transition(
    tx: &mut Write<'_>,
    request: RequestId,
    state: State,
    result: Option<Uuid>,
    assertion: Option<String>,
) -> Result<(), BrokerStoreError> {
    // Callers scope and check the row while holding the same SQLite writer reservation.
    let query = Query::update()
        .table(REQUESTS)
        .values([
            ("state", Expr::val(state.database_value())),
            ("result_id", Expr::val(result)),
            ("assertion", Expr::val(assertion)),
        ])
        .and_where(Expr::col("id").eq(request.uuid()))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    if sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?
        .rows_affected()
        != 1
    {
        return Err(BrokerStoreError::Unavailable);
    }
    clear(tx, request).await?;
    Ok(())
}

pub(super) fn db_time(now: ServerTime) -> Result<i64, BrokerStoreError> {
    Ok(i64::try_from(now.unix_seconds())?)
}
