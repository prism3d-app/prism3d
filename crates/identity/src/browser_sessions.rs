//! Persistence for independently revocable browser sessions. These records do
//! not grant access by themselves: admission must recheck the exact sign-in
//! method and the current workshop grant on its own Host executor.

use std::fmt;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration, Utc};
use prism3d_host_db::{Read, Transaction, query_read, query_tx};
use sea_query::{Condition, Expr, ExprTrait, LockType, Query, SelectStatement, UpdateStatement};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::cookie::{SessionKey, Way};
use crate::database::lock;

pub(crate) mod management;

const TABLE: &str = "browser_sessions";
const RECORD_COLUMNS: [&str; 8] = [
    "id",
    "profile_id",
    "access_version",
    "way",
    "mode",
    "absolute_deadline",
    "idle_deadline",
    "direct_proof_at",
];
const PERSONAL_LIFETIME: Duration = Duration::days(14);
const SHARED_LIFETIME: Duration = Duration::hours(8);
const SHARED_IDLE: Duration = Duration::minutes(15);
const SECRET_BYTES: usize = 32;
const COOKIE_CHARS: usize = (SECRET_BYTES * 8).div_ceil(6);

/// Scope local sessions to the deployment key. A restart keeps the same
/// scope; replacing the key invalidates old sessions. This is not a browser
/// credential or a hosted Identity registration.
#[must_use]
pub fn installation_id(key: &SessionKey) -> Uuid {
    let digest: [u8; 32] = Sha256::new()
        .chain_update(b"prism3d:browser-session-installation:v1")
        .chain_update(key)
        .finalize()
        .into();
    let (id, _) = digest
        .split_first_chunk::<16>()
        .expect("a SHA-256 digest has at least 16 bytes");
    Uuid::from_bytes(*id)
}

/// Default to a shared browser unless the person chose to remember it.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Mode {
    Personal,
    #[default]
    Shared,
}

impl Mode {
    const fn stored(self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Shared => "shared",
        }
    }

    const fn lifetime(self) -> Duration {
        match self {
            Self::Personal => PERSONAL_LIFETIME,
            Self::Shared => SHARED_LIFETIME,
        }
    }

    fn idle_deadline(self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match self {
            Self::Personal => None,
            Self::Shared => Some(now + SHARED_IDLE),
        }
    }
}

/// An opaque random bearer, distinct from the public management ID. The
/// database keeps only a digest.
pub struct Secret([u8; SECRET_BYTES]);

impl fmt::Debug for Secret {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("Secret([redacted])")
    }
}

impl Secret {
    /// Parse the canonical browser token, without accepting arbitrary input size.
    #[must_use]
    pub fn from_cookie(value: &str) -> Option<Self> {
        if value.len() != COOKIE_CHARS {
            return None;
        }
        let bytes = URL_SAFE_NO_PAD.decode(value).ok()?;
        bytes.try_into().ok().map(Self)
    }

    /// Use only for the outgoing session cookie.
    #[must_use]
    pub fn to_cookie(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.0)
    }

    fn digest(&self) -> Vec<u8> {
        Sha256::digest(self.0).to_vec()
    }
}

/// Evidence already established by a Host sign-in transaction.
pub struct Proof {
    pub installation_id: Uuid,
    pub profile_id: Uuid,
    pub access_version: i64,
    pub way: Way,
    pub direct_proof_at: Option<DateTime<Utc>>,
}

/// Session status, without a bearer or bearer digest.
#[derive(Debug, sqlx::FromRow)]
pub struct Record {
    pub id: Uuid,
    pub profile_id: Uuid,
    pub access_version: i64,
    #[sqlx(json)]
    pub way: Way,
    pub mode: Mode,
    pub absolute_deadline: DateTime<Utc>,
    pub idle_deadline: Option<DateTime<Utc>>,
    pub direct_proof_at: Option<DateTime<Utc>>,
}

/// The caller sets a cookie only after it commits the issue transaction.
pub struct Issued {
    pub record: Record,
    pub secret: Secret,
}

/// Only the timing of the currently authenticated browser, not a session ID
/// or any proof usable to authenticate a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, sqlx::FromRow)]
pub(crate) struct Window {
    pub mode: Mode,
    pub absolute_deadline: DateTime<Utc>,
    pub idle_deadline: Option<DateTime<Utc>>,
}

impl Record {
    pub(crate) fn window(&self) -> Window {
        Window {
            mode: self.mode,
            absolute_deadline: self.absolute_deadline,
            idle_deadline: self.idle_deadline,
        }
        .bounded()
    }

    pub(crate) fn deadline(&self) -> DateTime<Utc> {
        self.window().deadline()
    }
}

impl Window {
    fn bounded(mut self) -> Self {
        self.idle_deadline = self
            .idle_deadline
            .map(|idle| std::cmp::min(idle, self.absolute_deadline));
        self
    }

    pub(crate) fn deadline(self) -> DateTime<Utc> {
        self.idle_deadline.unwrap_or(self.absolute_deadline)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum IssueError {
    #[error("could not generate a browser session secret")]
    Random(#[source] getrandom::Error),
    #[error("could not encode the sign-in method")]
    Method(#[from] serde_json::Error),
    #[error("could not store the browser session")]
    Storage(#[from] sqlx::Error),
}

/// Insert a browser session into the caller's sign-in transaction. The caller
/// must establish local authority and pass server time, never a browser clock.
///
/// # Errors
/// Returns a randomness, encoding or storage failure without issuing a cookie.
pub async fn issue(
    tx: &mut Transaction<'_>,
    proof: Proof,
    mode: Mode,
    now: DateTime<Utc>,
) -> Result<Issued, IssueError> {
    let mut bytes = [0; SECRET_BYTES];
    getrandom::fill(&mut bytes).map_err(IssueError::Random)?;
    let secret = Secret(bytes);
    let record = Record {
        id: Uuid::new_v4(),
        profile_id: proof.profile_id,
        access_version: proof.access_version,
        way: proof.way,
        mode,
        absolute_deadline: now + mode.lifetime(),
        idle_deadline: mode.idle_deadline(now),
        direct_proof_at: proof.direct_proof_at,
    };
    let insert = Query::insert()
        .into_table(TABLE)
        .columns([
            "id",
            "installation_id",
            "profile_id",
            "secret_digest",
            "access_version",
            "way",
            "mode",
            "created_at",
            "last_activity_at",
            "absolute_deadline",
            "idle_deadline",
            "direct_proof_at",
        ])
        .values_panic([
            record.id.into(),
            proof.installation_id.into(),
            record.profile_id.into(),
            secret.digest().into(),
            record.access_version.into(),
            serde_json::to_value(record.way)?.into(),
            record.mode.stored().into(),
            now.into(),
            now.into(),
            record.absolute_deadline.into(),
            record.idle_deadline.into(),
            record.direct_proof_at.into(),
        ])
        .take();
    query_tx!(tx, insert, query_with, execute)?;
    Ok(Issued { record, secret })
}

/// Look up a live record without counting the read as activity.
///
/// # Errors
/// Returns storage failure rather than treating it as an absent record.
pub async fn current(
    db: Read<'_, '_>,
    installation_id: Uuid,
    secret: &Secret,
    now: DateTime<Utc>,
) -> sqlx::Result<Option<Record>> {
    let select = Query::select()
        .columns(RECORD_COLUMNS)
        .from(TABLE)
        .and_where(Expr::col("installation_id").eq(installation_id))
        .and_where(Expr::col("secret_digest").eq(secret.digest()))
        .cond_where(live_at(now))
        .take();
    query_read!(db, select, query_as_with, fetch_optional)
}

/// Record deliberate shared-browser activity after admission. Polling, reads
/// and background work must not call this. An expired record never revives.
///
/// # Errors
/// Returns storage failure; a stale or invalid session returns `None`.
pub(crate) async fn extend_shared(
    tx: &mut Transaction<'_>,
    installation_id: Uuid,
    secret: &Secret,
    now: DateTime<Utc>,
) -> sqlx::Result<Option<Window>> {
    let update = Query::update()
        .table(TABLE)
        .value("last_activity_at", now)
        .value("idle_deadline", now + SHARED_IDLE)
        .and_where(Expr::col("installation_id").eq(installation_id))
        .and_where(Expr::col("secret_digest").eq(secret.digest()))
        .and_where(Expr::col("mode").eq(Mode::Shared.stored()))
        .and_where(Expr::col("last_activity_at").lte(now))
        .cond_where(live_at(now))
        .returning(Query::returning().columns(["mode", "absolute_deadline", "idle_deadline"]))
        .take();
    let window: Option<Window> = query_tx!(tx, update, query_as_with, fetch_optional)?;
    Ok(window.map(Window::bounded))
}

/// End one browser, scoped to the already authorized profile and installation.
/// Do not remove or modify the passkey or provider link.
///
/// # Errors
/// Returns storage failure rather than claiming that sign-out took effect.
pub async fn revoke(
    tx: &mut Transaction<'_>,
    installation_id: Uuid,
    profile_id: Uuid,
    session_id: Uuid,
    now: DateTime<Utc>,
) -> sqlx::Result<bool> {
    let update = revoking(installation_id, now)
        .and_where(Expr::col("profile_id").eq(profile_id))
        .and_where(Expr::col("id").eq(session_id))
        .take();
    Ok(query_tx!(tx, update, query_with, execute)?.rows_affected() == 1)
}

/// Sign out by possession of this browser's proof, even if the profile or
/// credential has since lost permission. A different deployment is untouched.
pub(crate) async fn revoke_cookie(
    tx: &mut Transaction<'_>,
    installation_id: Uuid,
    secret: &Secret,
    now: DateTime<Utc>,
) -> sqlx::Result<()> {
    let update = revoking(installation_id, now)
        .and_where(Expr::col("secret_digest").eq(secret.digest()))
        .take();
    query_tx!(tx, update, query_with, execute)?;
    Ok(())
}

/// End only live browser sessions that used this exact hosted credential.
pub(crate) async fn revoke_method(
    tx: &mut Transaction<'_>,
    profile_id: Uuid,
    way: Way,
    now: DateTime<Utc>,
) -> Result<u64, IssueError> {
    let update = Query::update()
        .table(TABLE)
        .value("revoked_at", now)
        .and_where(Expr::col("profile_id").eq(profile_id))
        .and_where(Expr::col("way").eq(serde_json::to_value(way)?))
        .cond_where(live_at(now))
        .take();
    Ok(query_tx!(tx, update, query_with, execute)?.rows_affected())
}

fn revoking(installation_id: Uuid, now: DateTime<Utc>) -> UpdateStatement {
    Query::update()
        .table(TABLE)
        .value("revoked_at", now)
        .and_where(Expr::col("installation_id").eq(installation_id))
        .and_where(Expr::col("revoked_at").is_null())
        .take()
}

pub(crate) fn select_live(installation_id: Uuid, id: Uuid, now: DateTime<Utc>) -> SelectStatement {
    Query::select()
        .column("id")
        .from(TABLE)
        .and_where(Expr::col("installation_id").eq(installation_id))
        .and_where(Expr::col("id").eq(id))
        .cond_where(live_at(now))
        .take()
}

/// Hold the session through a write, after its profile and credential locks.
/// A renewal takes the update lock directly to avoid concurrent lock upgrades.
pub(crate) async fn hold_live(
    db: Read<'_, '_>,
    installation_id: Uuid,
    id: Uuid,
    now: DateTime<Utc>,
    lock_type: LockType,
) -> sqlx::Result<bool> {
    let mut select = select_live(installation_id, id, now);
    lock(&mut select, db.engine(), lock_type);
    let found: Option<Uuid> = query_read!(db, select, query_scalar_with, fetch_optional)?;
    Ok(found.is_some())
}

fn live_at(now: DateTime<Utc>) -> Condition {
    Condition::all()
        .add(Expr::col("revoked_at").is_null())
        .add(Expr::col("absolute_deadline").gt(now))
        .add(
            Condition::any()
                .add(Expr::col("idle_deadline").is_null())
                .add(Expr::col("idle_deadline").gt(now)),
        )
}

#[cfg(test)]
mod tests;
