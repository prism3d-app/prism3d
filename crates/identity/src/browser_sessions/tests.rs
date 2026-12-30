use chrono::TimeZone;
use prism3d_host_db::{Pool, query_pool};
use test_support::HostDatabase;

use super::*;

const INSTALLATION: Uuid = Uuid::from_u128(1);
const PROFILE: Uuid = Uuid::from_u128(2);
const PASSKEY: Uuid = Uuid::from_u128(3);

fn start_time() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 4, 1, 12, 0, 0).unwrap()
}

async fn fixture() -> HostDatabase {
    let database = HostDatabase::start().await;
    let profile = Query::insert()
        .into_table("profiles")
        .columns(["id", "name"])
        .values_panic([PROFILE.into(), "Fixture person".into()])
        .take();
    query_pool!(&database.pool, profile, query_with, execute).unwrap();
    let passkey = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            PASSKEY.into(),
            PROFILE.into(),
            PASSKEY.as_bytes().to_vec().into(),
            serde_json::json!({}).into(),
            "Fixture passkey".into(),
        ])
        .take();
    query_pool!(&database.pool, passkey, query_with, execute).unwrap();
    database
}

fn proof() -> Proof {
    Proof {
        installation_id: INSTALLATION,
        profile_id: PROFILE,
        access_version: 9,
        way: Way::Passkey(PASSKEY),
        direct_proof_at: Some(start_time()),
    }
}

async fn new_session(db: &Pool, mode: Mode) -> Issued {
    let mut tx = db.begin().await.unwrap();
    let issued = issue(&mut tx, proof(), mode, start_time()).await.unwrap();
    tx.commit().await.unwrap();
    issued
}

async fn touch(db: &Pool, secret: &Secret, now: DateTime<Utc>) -> bool {
    let mut tx = db.begin().await.unwrap();
    let accepted = extend_shared(&mut tx, INSTALLATION, secret, now)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    accepted.is_some()
}

#[tokio::test]
async fn one_passkey_can_establish_two_sessions_and_ending_one_does_not_end_the_other() {
    let database = fixture().await;
    let db = &database.pool;
    let first = new_session(db, Mode::Personal).await;
    let second = new_session(db, Mode::Personal).await;
    let now = start_time() + Duration::minutes(1);
    assert_ne!(first.record.id, second.record.id);
    assert_ne!(first.secret.to_cookie(), second.secret.to_cookie());
    assert_eq!(first.record.way, second.record.way);
    let old_cookie = first.secret.to_cookie();

    let mut tx = db.begin().await.unwrap();
    assert!(
        !revoke(&mut tx, INSTALLATION, Uuid::nil(), first.record.id, now)
            .await
            .unwrap()
    );
    assert!(
        revoke(&mut tx, INSTALLATION, PROFILE, first.record.id, now)
            .await
            .unwrap()
    );
    assert!(
        !revoke(&mut tx, INSTALLATION, PROFILE, first.record.id, now)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let replay = Secret::from_cookie(&old_cookie).unwrap();
    assert!(
        current(db.into(), INSTALLATION, &replay, now)
            .await
            .unwrap()
            .is_none()
    );
    let remaining = current(db.into(), INSTALLATION, &second.secret, now)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(remaining.id, second.record.id);
    assert_eq!(remaining.way, Way::Passkey(PASSKEY));
    assert_eq!(remaining.access_version, 9);
    let key = Query::select()
        .column("id")
        .from("passkeys")
        .and_where(Expr::col("profile_id").eq(PROFILE))
        .take();
    let key: Uuid = query_pool!(db, key, query_scalar_with, fetch_one).unwrap();
    assert_eq!(key, PASSKEY);
}

#[tokio::test]
async fn an_uncommitted_sign_in_cannot_leave_a_session() {
    let database = fixture().await;
    let mut tx = database.pool.begin().await.unwrap();
    let pending = issue(&mut tx, proof(), Mode::Personal, start_time())
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(
        current(
            (&database.pool).into(),
            INSTALLATION,
            &pending.secret,
            start_time()
        )
        .await
        .unwrap()
        .is_none()
    );
}

#[tokio::test]
async fn remembered_session_returns_after_reopening_its_database_until_the_absolute_deadline() {
    let database = fixture().await;
    let issued = new_session(&database.pool, Mode::Personal).await;
    let path = database.sqlite_path().unwrap_or_default();
    let reopened = Pool::connect(database.postgres_url(), &path).await.unwrap();
    let secret = Secret::from_cookie(&issued.secret.to_cookie()).unwrap();
    let deadline = start_time() + Duration::days(14);
    let session = current(
        (&reopened).into(),
        INSTALLATION,
        &secret,
        deadline - Duration::milliseconds(1),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(session.id, issued.record.id);
    assert_eq!(session.mode, Mode::Personal);
    assert_eq!(session.idle_deadline, None);
    assert_eq!(session.absolute_deadline, deadline);
    assert_eq!(session.direct_proof_at, Some(start_time()));
    assert!(
        current((&reopened).into(), Uuid::nil(), &secret, start_time())
            .await
            .unwrap()
            .is_none()
    );
    assert!(!touch(&reopened, &secret, deadline - Duration::seconds(1)).await);
    assert!(
        current((&reopened).into(), INSTALLATION, &secret, deadline)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn polling_does_not_extend_shared_idle_and_an_expired_cookie_cannot_refresh_it() {
    let database = fixture().await;
    let db = &database.pool;
    let issued = new_session(db, Mode::default()).await;
    let soon = start_time() + Duration::minutes(14);
    let deadline = start_time() + Duration::minutes(15);
    let current_row = current(db.into(), INSTALLATION, &issued.secret, soon)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current_row.mode, Mode::Shared);
    assert_eq!(current_row.idle_deadline, Some(deadline));
    assert!(
        current(db.into(), INSTALLATION, &issued.secret, deadline)
            .await
            .unwrap()
            .is_none()
    );
    assert!(!touch(db, &issued.secret, deadline).await);
}

#[tokio::test]
async fn shared_activity_extends_only_idle_never_the_eight_hour_absolute_limit() {
    let database = fixture().await;
    let db = &database.pool;
    let issued = new_session(db, Mode::Shared).await;
    // Deliberate activity keeps the idle deadline current up to the absolute limit.
    for minutes in (14..480).step_by(14) {
        assert!(
            touch(
                db,
                &issued.secret,
                start_time() + Duration::minutes(minutes)
            )
            .await
        );
    }
    let deadline = start_time() + Duration::hours(8);
    let current_row = current(
        db.into(),
        INSTALLATION,
        &issued.secret,
        deadline - Duration::milliseconds(1),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(current_row.absolute_deadline, deadline);
    assert_eq!(
        current_row.idle_deadline,
        Some(start_time() + Duration::minutes(491))
    );
    assert_eq!(current_row.window().idle_deadline, Some(deadline));
    assert_eq!(current_row.direct_proof_at, Some(start_time()));
    assert!(
        current(db.into(), INSTALLATION, &issued.secret, deadline)
            .await
            .unwrap()
            .is_none()
    );
    assert!(!touch(db, &issued.secret, deadline).await);
}

#[tokio::test]
async fn a_storage_failure_is_not_an_absent_session() {
    let database = fixture().await;
    let db = &database.pool;
    let issued = new_session(db, Mode::Personal).await;
    match db {
        Pool::Postgres(db) => db.close().await,
        Pool::Sqlite(db) => db.close().await,
    }
    assert!(matches!(
        current(db.into(), INSTALLATION, &issued.secret, start_time()).await,
        Err(sqlx::Error::PoolClosed)
    ));
}

#[test]
fn session_secrets_parse_canonically_and_never_appear_in_debug_output() {
    let secret = Secret([7; 32]);
    let value = secret.to_cookie();
    assert_eq!(
        Secret::from_cookie(&value).unwrap().digest(),
        secret.digest()
    );
    assert!(Secret::from_cookie(&format!("{value}=")).is_none());
    assert!(Secret::from_cookie(&"!".repeat(43)).is_none());
    assert_eq!(format!("{secret:?}"), "Secret([redacted])");
}
