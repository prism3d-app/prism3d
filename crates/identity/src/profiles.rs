//! People as local profiles (ADR 0004): a provider identity is linked to a profile by its issuer
//! and subject, and only a one-time code makes a new profile.

use prism3d_host_db::{Engine, Pool, Read, Transaction, query_pool, query_read, query_tx};
use sea_query::{Expr, ExprTrait, LockType, Order, PostgresQueryBuilder, Query, SelectStatement};
use sea_query_sqlx::SqlxBinder;
use sha2::Digest;
use sqlx::AssertSqlSafe;
use uuid::Uuid;

use crate::database::lock;

mod signup;
pub use signup::join;
pub(crate) use signup::{SignupCode, SignupKind, current_setup, provider_code, signup_code};

/// The spool codes' alphabet: capitals and digits without 0, O, 1, I and L.
const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH: usize = 12;
pub const NAME_LIMIT: usize = 60;

/// A fresh code, such as `7KQM-2RX9-TB4H`.
pub fn new_code() -> String {
    let mut code = String::with_capacity(CODE_LENGTH + 2);
    let mut taken = 0;
    while taken < CODE_LENGTH {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("operating system random");
        // 248 is the largest multiple of the alphabet's 31 letters below 256, so every letter is
        // as likely as another.
        for byte in bytes.into_iter().filter(|byte| *byte < 248) {
            if taken == CODE_LENGTH {
                break;
            }
            if taken > 0 && taken % 4 == 0 {
                code.push('-');
            }
            code.push(ALPHABET[usize::from(byte) % ALPHABET.len()] as char);
            taken += 1;
        }
    }
    code
}

/// What a code is stored as. Case, spaces and dashes do not matter.
pub fn code_hash(code: &str) -> String {
    let normal: String = code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_uppercase())
        .collect();
    hex(&sha2::Sha256::digest(normal.as_bytes()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A name a person chose for their profile, trimmed, or `None` when it is empty or too long.
pub fn profile_name(name: &str) -> Option<String> {
    let name = name.trim();
    let length = name.chars().count();
    (length > 0 && length <= NAME_LIMIT).then(|| name.to_string())
}

/// Rotate the startup code until initial enrollment commits. Never regenerate
/// it on an initialized Host, even if the entire roster is later lost.
pub async fn setup_code(pool: &Pool) -> Result<Option<String>, sqlx::Error> {
    let mut change = pool.begin().await?;
    lock_join_codes(&mut change).await?;
    let delete = Query::delete()
        .from_table("join_codes")
        .and_where(Expr::col("kind").eq("setup"))
        .take();
    query_tx!(&mut change, delete, query_with, execute)?;
    if initialized((&mut change).into()).await? {
        change.commit().await?;
        return Ok(None);
    }
    let code = new_code();
    let insert = Query::insert()
        .into_table("join_codes")
        .columns(["id", "code_hash", "kind"])
        .values_panic([
            Expr::val(Uuid::new_v4()),
            Expr::val(code_hash(&code)),
            Expr::val("setup"),
        ])
        .take();
    query_tx!(&mut change, insert, query_with, execute)?;
    change.commit().await?;
    Ok(Some(code))
}

pub(crate) async fn lock_join_codes(tx: &mut Transaction<'_>) -> sqlx::Result<()> {
    // Serialize setup and recovery code replacements even when no code row exists.
    if let Transaction::Postgres(db) = tx {
        // ast-grep-ignore: owner-handwritten-query
        sqlx::query("lock table join_codes in share row exclusive mode")
            .execute(&mut **db)
            .await?;
    }
    Ok(())
}

/// The id of a code that is still good, without using it up.
pub async fn good_code(pool: &Pool, code: &str) -> Result<Option<Uuid>, sqlx::Error> {
    let select = matching_code(code).column("id").take();
    query_pool!(pool, select, query_scalar_with, fetch_optional)
}

fn matching_code(code: &str) -> SelectStatement {
    // Enrollment rechecks this decision when consuming the code.
    signup::joinable()
        .and_where(Expr::col("code_hash").eq(code_hash(code)))
        .take()
}

/// Only a positively identified fresh Host offers setup.
pub(crate) async fn setup_due(pool: &Pool) -> sqlx::Result<bool> {
    Ok(!initialized(pool.into()).await?)
}

pub(crate) async fn initialized(db: Read<'_, '_>) -> sqlx::Result<bool> {
    let select = Query::select()
        .column("initialized")
        .from("workshop_local_state")
        .take();
    query_read!(db, select, query_scalar_with, fetch_one)
}

pub(crate) fn locked_roster(engine: Engine) -> SelectStatement {
    let mut select = Query::select()
        .column("id")
        .from("profiles")
        .order_by("id", Order::Asc)
        .take();
    lock(&mut select, engine, LockType::Update);
    select
}

/// Retire outstanding requests by or for a locked profile in the same
/// transaction as a grant rotation or deletion, before links disappear.
pub(crate) async fn retire_grant(db: &mut Transaction<'_>, profile: Uuid) -> sqlx::Result<()> {
    let delete = Query::delete()
        .from_table("join_codes")
        .and_where(
            Expr::col("for_profile")
                .eq(profile)
                .or(Expr::col("created_by").eq(profile)),
        )
        .take();
    query_tx!(db, delete, query_with, execute)?;
    crate::hosted_approval::retire_profile_approvals(db, profile).await
}

pub async fn linked_session(
    tx: &mut Transaction<'_>,
    profile: Uuid,
    issuer: &str,
    subject: &str,
) -> Result<Option<(Uuid, i64)>, sqlx::Error> {
    let mut grant = Query::select()
        .column("access_version")
        .from("profiles")
        .and_where(Expr::col("id").eq(profile))
        .and_where(Expr::col("suspended").not())
        .take();
    lock(&mut grant, tx.engine(), LockType::Share);
    let Some(version) = query_tx!(tx, grant, query_scalar_with, fetch_optional)? else {
        return Ok(None);
    };
    let mut link = Query::select()
        .column("link_id")
        .from("profile_sign_ins")
        .and_where(Expr::col("profile_id").eq(profile))
        .and_where(Expr::col("issuer").eq(issuer))
        .and_where(Expr::col("subject").eq(subject))
        .take();
    lock(&mut link, tx.engine(), LockType::Share);
    let link = query_tx!(tx, link, query_scalar_with, fetch_optional)?;
    Ok(link.map(|link| (link, version)))
}

/// A provider identity the sign-in host has already verified, with the code and
/// name it brought, if any. Never accept an issuer or subject from the browser.
pub struct Arrival<'a> {
    pub issuer: &'a str,
    pub subject: &'a str,
    pub provider_name: &'a str,
    pub code: Option<Uuid>,
    pub name: &'a str,
}

/// A profile lookup, not session authorization. For both `Linked` and `Joined`,
/// the host must call [`linked_session`] before issuing a cookie: even a suspended
/// profile can have a provider link.
#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    /// The identity is linked to this profile. A code it brought stays unused.
    Linked(Uuid),
    /// Its code made this profile, linked to the identity.
    Joined(Uuid),
    /// Not linked, and no code came with it.
    Unknown,
    /// Not linked, and its code has been used, has ended or was withdrawn.
    CodeGone,
}

/// A provider alone can return, accept an invitation or redeem an operator
/// recovery code. Initial setup needs a verified local passkey as well.
pub async fn admit(
    change: &mut Transaction<'_>,
    arrival: &Arrival<'_>,
) -> Result<Admission, sqlx::Error> {
    admit_provider(change, arrival, None).await
}

/// The passkey ceremony allocated its own profile ID before the prompt.
/// Only a new setup can claim it; never add a key to an existing link.
pub(crate) async fn admit_provider(
    change: &mut Transaction<'_>,
    arrival: &Arrival<'_>,
    setup_profile: Option<Uuid>,
) -> sqlx::Result<Admission> {
    lock_arrival(change, arrival).await?;
    let select = Query::select()
        .column("profile_id")
        .from("profile_sign_ins")
        .and_where(Expr::col("issuer").eq(arrival.issuer))
        .and_where(Expr::col("subject").eq(arrival.subject))
        .take();
    let linked: Option<Uuid> = query_tx!(change, select, query_scalar_with, fetch_optional)?;
    if let Some(profile) = linked {
        return Ok(Admission::Linked(profile));
    }
    let Some(code) = arrival.code else {
        return Ok(Admission::Unknown);
    };
    let profile = setup_profile.unwrap_or_else(Uuid::new_v4);
    let expected = if setup_profile.is_some() {
        Expr::col("kind").eq("setup")
    } else {
        Expr::col("kind").is_in(["invite", "admin_recovery"])
    };
    if !signup::join_with_kind(change, code, Some(expected), profile, arrival.name).await? {
        return Ok(Admission::CodeGone);
    }
    let insert = Query::insert()
        .into_table("profile_sign_ins")
        .columns([
            "issuer",
            "subject",
            "profile_id",
            "provider_name",
            "link_id",
        ])
        .values_panic([
            Expr::val(arrival.issuer),
            Expr::val(arrival.subject),
            Expr::val(profile),
            Expr::val(arrival.provider_name),
            Expr::val(Uuid::new_v4()),
        ])
        .take();
    query_tx!(change, insert, query_with, execute)?;
    Ok(Admission::Joined(profile))
}

async fn lock_arrival(tx: &mut Transaction<'_>, arrival: &Arrival<'_>) -> sqlx::Result<()> {
    // The Postgres transaction lock serializes concurrent arrivals before a link exists.
    let Transaction::Postgres(db) = tx else {
        return Ok(());
    };
    let (sql, args) = Query::select()
        .expr(Expr::cust_with_exprs(
            "pg_advisory_xact_lock(hashtext($1 || ' ' || $2))",
            [Expr::val(arrival.issuer), Expr::val(arrival.subject)],
        ))
        .build_sqlx(PostgresQueryBuilder);
    sqlx::query_with(AssertSqlSafe(sql), args)
        .execute(&mut **db)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::code_hash;
    use super::new_code;
    use super::profile_name;

    #[test]
    fn a_code_is_three_groups_of_four_from_the_spool_alphabet_and_new_each_time() {
        let code = new_code();
        let groups: Vec<&str> = code.split('-').collect();
        assert_eq!(groups.len(), 3, "{code}");
        assert!(groups.iter().all(|group| group.len() == 4));
        assert!(
            code.chars()
                .all(|c| c == '-' || "ABCDEFGHJKMNPQRSTUVWXYZ23456789".contains(c))
        );
        assert_ne!(new_code(), new_code());
    }

    #[test]
    fn a_code_is_matched_whatever_its_case_spaces_or_dashes() {
        assert_eq!(code_hash("7KQM-2RX9-TB4H"), code_hash(" 7kqm 2rx9tb4h "));
        assert_ne!(code_hash("7KQM-2RX9-TB4H"), code_hash("7KQM-2RX9-TB4J"));
    }

    #[test]
    fn a_name_is_trimmed_and_between_1_and_60_characters() {
        assert_eq!(profile_name("  Max "), Some("Max".to_string()));
        assert_eq!(profile_name("   "), None);
        assert_eq!(profile_name(&"é".repeat(60)), Some("é".repeat(60)));
        assert_eq!(profile_name(&"x".repeat(61)), None);
    }
}
