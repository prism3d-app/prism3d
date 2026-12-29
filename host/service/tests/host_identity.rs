#[path = "host_identity/automations.rs"]
mod automations;
#[path = "host_identity/devices.rs"]
mod devices;
mod support;

use std::time::Duration;

use axum::http::HeaderMap;
use prism3d_contracts::host::identity_v1::{
    Action, AdmissionTarget, Caller, Identity, IdentityError, JobControl, bind_caller_audience,
};
use prism3d_host::{HostPool, HostTransaction, LocalIdentity};
use prism3d_identity::cookie::Way;
use prism3d_identity::sign_in::{checked_session, permissions::Access};
use sqlx::postgres::PgPoolOptions;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use support::{
    PASSKEY, PROFILE, VERSION, close, config, cookie_headers, database, fixture_query, host,
    session_headers, user,
};
use uuid::Uuid;

const PRINTER: Uuid = Uuid::from_u128(3);

#[tokio::test]
async fn sqlite_admission_reads_the_committed_grant_without_waiting_for_a_writer() {
    let database = test_support::HostDatabase::start_sqlite().await;
    let pool = &database.pool;
    user(pool, &[PRINTER]).await;
    let identity = LocalIdentity::new(host(pool).await);
    let headers = session_headers(pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;

    let HostTransaction::Sqlite(mut writer, _) = pool.begin().await.unwrap() else {
        panic!("the fixture must reserve the SQLite writer");
    };
    sqlx::query("delete from passkeys where id=$1")
        .bind(PASSKEY)
        .execute(&mut *writer)
        .await
        .unwrap();
    let (access, admission) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(
            identity.current(&headers),
            identity.admit(&caller, AdmissionTarget::Profile),
        )
    })
    .await
    .expect("read the committed credential while revocation is still uncommitted");
    assert_eq!(
        access.unwrap(),
        Some(Access::User {
            profile: PROFILE,
            version: VERSION,
            printer_ids: Some(vec![PRINTER]),
        })
    );
    assert_eq!(admission, Ok(PROFILE.into()));

    let hold = identity.hold_request(&headers, Action::ViewWorkshop);
    tokio::pin!(hold);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut hold)
            .await
            .is_err(),
        "an operation needing a fence must still wait for the writer"
    );
    writer.commit().await.unwrap();
    assert!(hold.await.unwrap().is_none());
    assert_eq!(identity.current(&headers).await.unwrap(), None);
    assert_eq!(
        identity.admit(&caller, AdmissionTarget::Profile).await,
        Err(IdentityError::NotAdmitted)
    );
}

async fn verified_caller(identity: &LocalIdentity, headers: &HeaderMap) -> Caller {
    let (caller, profile) = identity
        .verified_session(headers)
        .await
        .expect("verify session")
        .expect("fixture is signed in");
    assert_eq!(profile, PROFILE.into());
    caller
}

#[tokio::test]
async fn caller_from_another_issuer_never_enters_the_registered_audience() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let host = host(&database.pool).await;
    let identity = LocalIdentity::new(host.clone());
    let other = LocalIdentity::new(host);
    let (issuer, _) = bind_caller_audience();
    let unverified = issuer.issue(PROFILE);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let foreign = verified_caller(&other, &headers).await;
    for caller in [&unverified, &foreign] {
        assert_eq!(
            identity.admit(caller, AdmissionTarget::Inventory).await,
            Err(IdentityError::NotAdmitted)
        );
        assert!(matches!(
            identity.hold_filament_administration(caller).await,
            Ok(None)
        ));
    }
    assert_eq!(
        other
            .clone()
            .admit(&foreign, AdmissionTarget::Inventory)
            .await,
        Ok(PROFILE.into())
    );
}

#[tokio::test]
async fn filament_client_admission_requires_a_current_verified_admin() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let user = verified_caller(&identity, &headers).await;
    assert_eq!(
        identity.admit(&user, AdmissionTarget::Profile).await,
        Ok(PROFILE.into())
    );
    assert_eq!(
        identity
            .admit(&user, AdmissionTarget::FilamentClients)
            .await,
        Err(IdentityError::Forbidden)
    );
    assert!(matches!(
        identity.hold_filament_administration(&user).await,
        Ok(None)
    ));
    fixture_query!(
        execute, &database.pool,
        "update profiles set workshop_role='admin', printer_ids=null, access_version=$1 where id=$2",
        VERSION + 1, PROFILE,
    )
    .unwrap();
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION + 1).await;
    let admin = verified_caller(&identity, &headers).await;
    assert_eq!(
        identity
            .admit(&admin, AdmissionTarget::FilamentClients)
            .await,
        Ok(PROFILE.into())
    );
    assert_eq!(
        identity
            .admit(&user, AdmissionTarget::FilamentClients)
            .await,
        Err(IdentityError::NotAdmitted)
    );
}

#[tokio::test]
async fn a_missing_session_cannot_supply_a_profile_or_grant() {
    let database = database().await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = HeaderMap::new();
    assert!(matches!(
        identity.verified_session(&headers).await,
        Ok(None)
    ));
    assert_eq!(identity.current(&headers).await.unwrap(), None);
    assert!(matches!(
        identity.hold_request(&headers, Action::ViewWorkshop).await,
        Ok(None)
    ));
}

#[tokio::test]
async fn a_grant_hold_requires_a_nonempty_set_of_permitted_actions() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    for actions in [&[][..], &[Action::ViewWorkshop, Action::Administer][..]] {
        assert!(
            identity
                .hold_actions(&caller, actions)
                .await
                .unwrap()
                .is_none()
        );
    }
    let allowed = identity
        .hold_actions(&caller, &[Action::ViewWorkshop, Action::MaintainInventory])
        .await
        .unwrap();
    assert_eq!(allowed.unwrap().0.profile(), PROFILE);
}

#[tokio::test]
async fn a_removed_passkey_revokes_the_caller_and_http_access() {
    let database = database().await;
    user(&database.pool, &[PRINTER]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;

    fixture_query!(
        execute,
        &database.pool,
        "delete from passkeys where id=$1",
        PASSKEY
    )
    .unwrap();

    assert_eq!(
        identity.admit(&caller, AdmissionTarget::Inventory).await,
        Err(IdentityError::NotAdmitted)
    );
    assert_eq!(
        identity.authorize(&caller, Action::ViewWorkshop).await,
        Err(IdentityError::NotAdmitted)
    );
    assert!(matches!(
        identity.verified_session(&headers).await,
        Ok(None)
    ));
    assert_eq!(identity.current(&headers).await.unwrap(), None);
    let mut tx = database.pool.begin().await.unwrap();
    assert_eq!(
        identity
            .hold(&mut tx, &caller, Action::ViewWorkshop)
            .await
            .unwrap(),
        None
    );
    assert!(
        !identity
            .recheck(&headers, &mut tx, Action::ViewWorkshop)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn permission_checks_resolve_printer_scope_and_reject_old_grant_versions() {
    let database = database().await;
    user(&database.pool, &[PRINTER]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    let permitted = Action::Operate {
        machine: PRINTER.into(),
        job: JobControl::SubmittedBy(PROFILE.into()),
    };
    let outside_scope = Action::Assign {
        machine: Uuid::from_u128(4).into(),
    };
    assert_eq!(
        identity.authorize(&caller, permitted).await,
        Ok(PROFILE.into())
    );
    assert_eq!(
        identity.authorize(&caller, outside_scope).await,
        Err(IdentityError::Forbidden)
    );
    fixture_query!(
        execute,
        &database.pool,
        "update profiles set access_version=$1 where id=$2",
        VERSION + 1,
        PROFILE,
    )
    .unwrap();
    assert_eq!(
        identity.authorize(&caller, permitted).await,
        Err(IdentityError::NotAdmitted)
    );
    let new_headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION + 1).await;
    let caller = verified_caller(&identity, &new_headers).await;
    assert_eq!(
        identity.authorize(&caller, permitted).await,
        Ok(PROFILE.into())
    );
}

#[tokio::test]
async fn scoped_users_can_work_on_their_own_requests_but_not_administer_the_workshop() {
    let database = database().await;
    user(&database.pool, &[PRINTER]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    let own = PROFILE.into();
    let other = Uuid::from_u128(12).into();
    for action in [
        Action::ViewProduction,
        Action::MaintainInventory,
        Action::Submit,
        Action::Assign {
            machine: PRINTER.into(),
        },
        Action::Personal { owner: own },
        Action::ManageRequest { submitter: own },
        Action::Operate {
            machine: PRINTER.into(),
            job: JobControl::Idle,
        },
    ] {
        assert_eq!(
            identity.authorize(&caller, action).await,
            Ok(own),
            "{action:?}"
        );
    }
    for action in [
        Action::Administer,
        Action::Personal { owner: other },
        Action::ManageRequest { submitter: other },
        Action::Operate {
            machine: PRINTER.into(),
            job: JobControl::Observed,
        },
    ] {
        assert_eq!(
            identity.authorize(&caller, action).await,
            Err(IdentityError::Forbidden),
            "{action:?}"
        );
    }
}

#[tokio::test]
async fn an_unavailable_database_prevents_verification_even_for_an_existing_caller() {
    let database = database().await;
    user(&database.pool, &[]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let headers = session_headers(&database.pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    close(&database.pool).await;
    assert_eq!(
        identity.admit(&caller, AdmissionTarget::Inventory).await,
        Err(IdentityError::Unavailable)
    );
    assert!(matches!(
        identity.verified_session(&headers).await,
        Err(sqlx::Error::PoolClosed)
    ));
}

#[tokio::test]
async fn an_already_expired_session_is_refused_even_when_the_grant_cannot_be_locked() {
    let database = database().await;
    user(&database.pool, &[PRINTER]).await;
    let identity = LocalIdentity::new(host(&database.pool).await);
    let cookie = test_support::browser_cookie_at(
        &database.pool,
        &config().session_key,
        Way::Passkey(PASSKEY),
        PROFILE,
        VERSION,
        chrono::Utc::now() - chrono::TimeDelta::days(15),
    )
    .await;
    let headers = cookie_headers(&cookie);

    let mut tx = if let Some(pg) = database.pool.postgres() {
        // PostgreSQL refuses grant row locks in a read-only transaction.
        HostTransaction::Postgres(pg.begin_with("begin read only").await.unwrap())
    } else {
        let mut tx = database.pool.begin().await.unwrap();
        let HostTransaction::Sqlite(connection, _) = &mut tx else {
            unreachable!()
        };
        sqlx::query("alter table profiles rename to missing_profiles")
            .execute(&mut **connection)
            .await
            .unwrap();
        tx
    };
    assert!(
        !identity
            .recheck(&headers, &mut tx, Action::ViewWorkshop)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn bundle_recheck_uses_the_callers_sole_database_connection() {
    let database = database().await;
    user(&database.pool, &[PRINTER]).await;
    let pool = if let Some(url) = database.postgres_url() {
        PgPoolOptions::new()
            .max_connections(1)
            .connect(url)
            .await
            .unwrap()
            .into()
    } else {
        let options = SqliteConnectOptions::new().filename(database.sqlite_path().unwrap());
        HostPool::Sqlite(
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap(),
        )
    };
    let host = host(&pool).await;
    let identity = LocalIdentity::new(host.clone());
    let headers = session_headers(&pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    let session = checked_session(&host, &headers).await.unwrap().unwrap();
    assert_eq!((session.profile_id, session.version), (PROFILE, VERSION));
    let action = Action::Assign {
        machine: PRINTER.into(),
    };
    let mut tx = pool.begin().await.unwrap();
    let access = identity.hold(&mut tx, &caller, action).await.unwrap();
    assert_eq!(
        access,
        Some(Access::User {
            profile: PROFILE,
            version: VERSION,
            printer_ids: Some(vec![PRINTER])
        })
    );
    assert!(
        tokio::time::timeout(
            Duration::from_secs(5),
            identity.recheck(&headers, &mut tx, action)
        )
        .await
        .expect("recheck must use the already held pool connection")
        .unwrap()
    );
}

async fn administrator(pool: &HostPool) -> LocalIdentity {
    user(pool, &[]).await;
    fixture_query!(
        execute,
        pool,
        "update profiles set workshop_role='admin', printer_ids=null where id=$1",
        PROFILE,
    )
    .unwrap();
    LocalIdentity::new(host(pool).await)
}

#[tokio::test]
async fn a_client_write_holds_the_admin_grant_until_the_owner_finishes() {
    let database = database().await;
    let pool = &database.pool;
    let identity = administrator(pool).await;
    let headers = session_headers(pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    let guard = identity
        .hold_filament_administration(&caller)
        .await
        .unwrap()
        .expect("admit the client write with the Admin grant locked");

    if let Some(pool) = pool.postgres() {
        let mut writer = pool.begin().await.unwrap();
        sqlx::query("set local lock_timeout = '50ms'")
            .execute(&mut *writer)
            .await
            .unwrap();
        let blocked = sqlx::query("update profiles set suspended=true")
            .execute(&mut *writer)
            .await
            .expect_err("the Admin grant must remain held during the client write");
        assert_eq!(
            blocked
                .as_database_error()
                .and_then(|db| db.code())
                .as_deref(),
            Some("55P03")
        );
        writer.rollback().await.unwrap();
        guard.rollback().await.unwrap();
        suspend(&database.pool).await;
    } else {
        let writer = suspend(pool);
        tokio::pin!(writer);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut writer)
                .await
                .is_err()
        );
        guard.rollback().await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), writer)
            .await
            .unwrap();
    }

    assert_eq!(
        identity
            .admit(&caller, AdmissionTarget::FilamentClients)
            .await,
        Err(IdentityError::NotAdmitted)
    );
    assert!(matches!(
        identity.hold_filament_administration(&caller).await,
        Ok(None)
    ));
}

async fn suspend(pool: &HostPool) {
    fixture_query!(execute, pool, "update profiles set suspended=true").unwrap();
}

#[tokio::test]
async fn client_administration_refuses_an_unverifiable_credential_until_it_returns() {
    let database = database().await;
    let pool = &database.pool;
    let identity = administrator(pool).await;
    let headers = session_headers(pool, Way::Passkey(PASSKEY), VERSION).await;
    let caller = verified_caller(&identity, &headers).await;
    fixture_query!(
        execute,
        pool,
        "alter table passkeys rename to fixture_passkeys"
    )
    .unwrap();
    let error = identity
        .hold_filament_administration(&caller)
        .await
        .expect_err("do not permit a client write without an exact credential");
    assert_eq!(
        error
            .as_database_error()
            .and_then(|db| db.code())
            .as_deref(),
        Some(if pool.postgres().is_some() {
            "42P01"
        } else {
            "1"
        })
    );
    assert_eq!(
        identity
            .admit(&caller, AdmissionTarget::FilamentClients)
            .await,
        Err(IdentityError::Unavailable)
    );

    fixture_query!(
        execute,
        pool,
        "alter table fixture_passkeys rename to passkeys"
    )
    .unwrap();
    assert_eq!(
        identity
            .admit(&caller, AdmissionTarget::FilamentClients)
            .await,
        Ok(PROFILE.into())
    );
}
