use chrono::{DateTime, Utc};
use prism3d_host_db::Pool;
use prism3d_identity::{
    browser_sessions::{Mode, Proof, installation_id, issue},
    cookie::{SessionKey, Way},
};
use uuid::Uuid;

/// Store a personal browser session in the fixture's Host database and return
/// the raw cookie value, without the name or attributes.
///
/// # Panics
/// Panics if the fixture's Host database cannot commit the session.
pub async fn browser_cookie(
    host: &Pool,
    key: &SessionKey,
    way: Way,
    profile_id: Uuid,
    access_version: i64,
) -> String {
    browser_cookie_at(host, key, way, profile_id, access_version, Utc::now()).await
}

/// Issue the same fixture at a specified instant for deadline tests. Treat
/// issuance as direct sign-in, with the way and grant version supplied as-is
/// even in refusal tests.
///
/// # Panics
/// Panics if the fixture's Host database cannot commit the session.
pub async fn browser_cookie_at(
    host: &Pool,
    key: &SessionKey,
    way: Way,
    profile_id: Uuid,
    access_version: i64,
    now: DateTime<Utc>,
) -> String {
    let mut tx = host.begin().await.expect("begin Host fixture transaction");
    let issued = issue(
        &mut tx,
        Proof {
            installation_id: installation_id(key),
            profile_id,
            access_version,
            way,
            direct_proof_at: Some(now),
        },
        Mode::Personal,
        now,
    )
    .await
    .expect("issue Host fixture browser session");
    tx.commit()
        .await
        .expect("commit Host fixture browser session");
    issued.secret.to_cookie()
}
