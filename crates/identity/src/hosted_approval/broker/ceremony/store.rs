use sea_query::{Expr, ExprTrait, OnConflict, Query, SqliteQueryBuilder};
use sea_query_sqlx::SqlxBinder;
use sqlx::{AssertSqlSafe, Sqlite};
use uuid::Uuid;

use super::super::{
    StoredRequestId,
    store::{Write, db_time},
};
use super::{
    BrokerStoreError, BrowserAttempt, Challenge, Context, InstallationId, Link, Provider,
    ServerTime, Start,
};

const REQUESTS: &str = "approval_requests";
const LINKS: &str = "approval_links";
const ATTEMPTS: &str = "approval_ceremonies";
const ACCOUNTS: &str = "hosted_accounts";
const SUBJECTS: &str = "hosted_subjects";
/// Limit provider transactions even for a publicly shared approval address.
const ATTEMPTS_PER_REQUEST: i64 = 8;

pub(in crate::hosted_approval::broker) async fn expire_ceremonies(
    tx: &mut Write<'_>,
    now: ServerTime,
) -> Result<(), BrokerStoreError> {
    let query = Query::delete()
        .from_table(REQUESTS)
        .and_where(Expr::col("expires_at").lte(db_time(now)?))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(in crate::hosted_approval::broker) async fn clear(
    tx: &mut Write<'_>,
    request: StoredRequestId,
) -> Result<(), BrokerStoreError> {
    let query = Query::delete()
        .from_table(ATTEMPTS)
        .and_where(Expr::col("request_id").eq(request.0))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) async fn ensure_link(
    tx: &mut Write<'_>,
    request: StoredRequestId,
) -> Result<Link, BrokerStoreError> {
    let code = format!("{:06X}", Uuid::new_v4().as_fields().0 >> 8);
    let query = Query::insert()
        .into_table(LINKS)
        .columns(["request_id", "handle", "comparison_code"])
        .values_panic([request.0.into(), Uuid::new_v4().into(), code.into()])
        .on_conflict(OnConflict::column("request_id").do_nothing().to_owned())
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    let query = Query::select()
        .from(LINKS)
        .columns(["handle", "comparison_code"])
        .and_where(Expr::col("request_id").eq(request.0))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    Ok(sqlx::query_as_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?)
}

pub(super) async fn context<'c>(
    connection: impl sqlx::Executor<'c, Database = Sqlite>,
    handle: Uuid,
    now: ServerTime,
) -> Result<Context, BrokerStoreError> {
    let query = Query::select()
        .from(LINKS)
        .inner_join(
            REQUESTS,
            Expr::col((REQUESTS, "id")).equals((LINKS, "request_id")),
        )
        .columns([(LINKS, "request_id"), (LINKS, "comparison_code")])
        .columns([
            (REQUESTS, "installation"),
            (REQUESTS, "origin"),
            (REQUESTS, "binding"),
        ])
        .and_where(Expr::col("handle").eq(handle))
        .and_where(current_pending(now)?)
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_as_with(AssertSqlSafe(sql), args)
        .fetch_optional(connection)
        .await?
        .ok_or(BrokerStoreError::Unavailable)
}

pub(super) async fn begin(
    tx: &mut Write<'_>,
    request: StoredRequestId,
    provider: Provider,
    start: &Start,
) -> Result<(), BrokerStoreError> {
    let count = Query::select()
        .from(ATTEMPTS)
        .expr(Expr::col("id").count())
        .and_where(Expr::col("request_id").eq(request.0))
        .take();
    let (sql, args) = count.build_sqlx(SqliteQueryBuilder);
    let count: i64 = sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?;
    if count >= ATTEMPTS_PER_REQUEST {
        return Err(BrokerStoreError::AttemptLimit);
    }
    let browser = BrowserAttempt {
        id: start.id,
        proof: start.proof,
    };
    let query = Query::insert()
        .into_table(ATTEMPTS)
        .columns([
            "id",
            "request_id",
            "provider",
            "browser_digest",
            "verifier",
            "nonce",
        ])
        .values_panic([
            start.id.into(),
            request.0.into(),
            provider.path().into(),
            browser.digest().into(),
            start.challenge.verifier.as_str().into(),
            start.challenge.nonce.as_str().into(),
        ])
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

fn browser_matches(attempt: BrowserAttempt) -> Expr {
    Expr::col("id")
        .eq(attempt.id)
        .and(Expr::col("browser_digest").eq(attempt.digest()))
}

fn pending(now: ServerTime) -> Result<Expr, BrokerStoreError> {
    let ids = Query::select()
        .column("id")
        .from(REQUESTS)
        .and_where(current_pending(now)?)
        .take();
    Ok(Expr::col("request_id").in_subquery(ids))
}

fn current_pending(now: ServerTime) -> Result<Expr, BrokerStoreError> {
    Ok(Expr::col("state")
        .eq("pending")
        .and(Expr::col("expires_at").gt(db_time(now)?))
        // An unfinished pre-machine request has no namespaced key or saved wire ID.
        .and(Expr::cust("json_type(binding, '$.request_id') = 'text'")))
}

pub(super) async fn claim_callback(
    tx: &mut Write<'_>,
    attempt: BrowserAttempt,
    provider: Provider,
    now: ServerTime,
) -> Result<Challenge, BrokerStoreError> {
    let query = Query::select()
        .from(ATTEMPTS)
        .columns(["verifier", "nonce"])
        .and_where(browser_matches(attempt))
        .and_where(pending(now)?)
        .and_where(Expr::col("provider").eq(provider.path()))
        .and_where(Expr::col("verifier").is_not_null())
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    let challenge = sqlx::query_as_with(AssertSqlSafe(sql), args)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(BrokerStoreError::Unavailable)?;
    let clear = Query::update()
        .table(ATTEMPTS)
        .values([
            ("verifier", Expr::val(None::<String>)),
            ("nonce", Expr::val(None::<String>)),
        ])
        .and_where(Expr::col("id").eq(attempt.id))
        .take();
    let (sql, args) = clear.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    Ok(challenge)
}

pub(super) async fn record_provider(
    tx: &mut Write<'_>,
    attempt: BrowserAttempt,
    (provider, subject, auth_time): (Provider, String, Option<i64>),
    now: ServerTime,
) -> Result<Uuid, BrokerStoreError> {
    let update = Query::update()
        .table(ATTEMPTS)
        .values([
            ("subject", Expr::val(subject)),
            ("authenticated_at", Expr::val(auth_time)),
        ])
        .and_where(browser_matches(attempt))
        .and_where(pending(now)?)
        .and_where(Expr::col("provider").eq(provider.path()))
        .and_where(Expr::col("verifier").is_null())
        .and_where(Expr::col("subject").is_null())
        .returning_col("request_id")
        .take();
    let (sql, args) = update.build_sqlx(SqliteQueryBuilder);
    let request: Uuid = sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(BrokerStoreError::Unavailable)?;
    let query = Query::select()
        .from(LINKS)
        .column("handle")
        .and_where(Expr::col("request_id").eq(request))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    Ok(sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?)
}

#[derive(sqlx::FromRow)]
pub(super) struct Candidate {
    provider: String,
    subject: String,
    authenticated_at: Option<i64>,
}

impl Candidate {
    pub(super) fn provider(&self) -> Result<Provider, BrokerStoreError> {
        match self.provider.as_str() {
            "google" => Ok(Provider::Google),
            "github" => Ok(Provider::Github),
            _ => Err(BrokerStoreError::InvalidEvidence),
        }
    }

    pub(super) fn authenticated_at(&self) -> Result<Option<ServerTime>, BrokerStoreError> {
        Ok(self
            .authenticated_at
            .map(u64::try_from)
            .transpose()?
            .map(ServerTime::from_unix_seconds))
    }
}

pub(super) async fn candidate<'c>(
    connection: impl sqlx::Executor<'c, Database = Sqlite>,
    request: StoredRequestId,
    attempt: BrowserAttempt,
) -> Result<Candidate, BrokerStoreError> {
    let query = Query::select()
        .from(ATTEMPTS)
        .columns(["provider", "subject", "authenticated_at"])
        .and_where(browser_matches(attempt))
        .and_where(Expr::col("request_id").eq(request.0))
        .and_where(Expr::col("subject").is_not_null())
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    sqlx::query_as_with(AssertSqlSafe(sql), args)
        .fetch_optional(connection)
        .await?
        .ok_or(BrokerStoreError::Unavailable)
}

pub(super) async fn map_subject(
    tx: &mut Write<'_>,
    installation: InstallationId,
    candidate: &Candidate,
) -> Result<Uuid, BrokerStoreError> {
    let account = account(tx, candidate).await?;
    let scope = installation.uuid();
    let insert = Query::insert()
        .into_table(SUBJECTS)
        .columns(["account", "installation", "subject"])
        .values_panic([account.into(), scope.into(), Uuid::new_v4().into()])
        .on_conflict(
            OnConflict::columns(["account", "installation"])
                .do_nothing()
                .to_owned(),
        )
        .take();
    let (sql, args) = insert.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    let query = Query::select()
        .from(SUBJECTS)
        .column("subject")
        .and_where(Expr::col("account").eq(account))
        .and_where(Expr::col("installation").eq(scope))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    Ok(sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?)
}

async fn account(tx: &mut Write<'_>, candidate: &Candidate) -> Result<Uuid, BrokerStoreError> {
    let issuer = candidate.provider()?.issuer();
    let subject = candidate.subject.as_str();
    let insert = Query::insert()
        .into_table(ACCOUNTS)
        .columns(["id", "issuer", "subject"])
        .values_panic([Uuid::new_v4().into(), issuer.into(), subject.into()])
        .on_conflict(
            OnConflict::columns(["issuer", "subject"])
                .do_nothing()
                .to_owned(),
        )
        .take();
    let (sql, args) = insert.build_sqlx(SqliteQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **tx)
        .await?;
    let query = Query::select()
        .from(ACCOUNTS)
        .column("id")
        .and_where(Expr::col("issuer").eq(issuer))
        .and_where(Expr::col("subject").eq(subject))
        .take();
    let (sql, args) = query.build_sqlx(SqliteQueryBuilder);
    Ok(sqlx::query_scalar_with(AssertSqlSafe(sql), args)
        .fetch_one(&mut **tx)
        .await?)
}
