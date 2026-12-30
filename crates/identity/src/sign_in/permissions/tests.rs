use super::*;
use crate::browser_sessions;
use crate::cookie::Way;
use crate::sign_in::{Target, admitted, authorize};
use crate::{ForwardedIdentity, Product, Provider};
use chrono::Utc;
use serde_json::json;
use test_support::HostDatabase;

const ADMIN: Uuid = Uuid::from_u128(10);
const USER: Uuid = Uuid::from_u128(20);
const PRINTER: Uuid = Uuid::from_u128(30);
const PROVIDER: Uuid = Uuid::from_u128(40);
const LINK: Uuid = Uuid::from_u128(50);

fn host(pool: &Pool) -> AppState {
    AppState {
        pool: pool.clone(),
        product: Product::Prism3D,
        grant_fences: GrantFences::default(),
        session_key: [9; 32].into(),
        public_url: "http://localhost".to_string(),
        providers: Default::default(),
        hosted_approvals: None,
        http: reqwest::Client::new(),
        web_index: None,
        login_index: None,
    }
}

async fn signed_in(host: &AppState, profile: Uuid, role: &str) -> HeaderMap {
    let insert = Query::insert()
        .into_table("profiles")
        .columns(["id", "name", "workshop_role"])
        .values_panic([
            profile.into(),
            "Fixture person".into(),
            role.to_owned().into(),
        ])
        .take();
    query_pool!(&host.pool, insert, query_with, execute).unwrap();
    let credential = Uuid::new_v4();
    let insert = Query::insert()
        .into_table("passkeys")
        .columns(["id", "profile_id", "credential_id", "credential", "label"])
        .values_panic([
            credential.into(),
            profile.into(),
            credential.as_bytes().to_vec().into(),
            json!({}).into(),
            "Fixture device".into(),
        ])
        .take();
    query_pool!(&host.pool, insert, query_with, execute).unwrap();
    issued_cookie(host, Way::Passkey(credential), profile).await
}

async fn issued_cookie(host: &AppState, way: Way, profile: Uuid) -> HeaderMap {
    let mut change = host.pool.begin().await.unwrap();
    let issued = session::issue(host, &HeaderMap::new(), &mut change, way, profile, 0)
        .await
        .unwrap();
    change.commit().await.unwrap();
    cookie_headers(&issued.secret.to_cookie())
}

fn cookie_headers(cookie: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("prism3d_session={cookie}").parse().unwrap(),
    );
    headers
}

fn provider(issuer: &str) -> Provider {
    Provider {
        id: PROVIDER,
        name: "Fixture provider".into(),
        protocol: "oidc".into(),
        issuer_url: Some(issuer.into()),
        authorize_url: None,
        token_url: None,
        user_url: None,
        scope: None,
        response_mode: "query".into(),
        client_id: "fixture-client".into(),
        client_secret: "fixture-secret".into(),
    }
}

#[tokio::test]
async fn no_target_accepts_forged_headers_on_an_empty_workshop() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let forged = ForwardedIdentity::Admin(ADMIN).headers();
    assert_eq!(admitted(&host, &forged).await, Ok(false));
    for target in [Target::Profile, Target::Inventory, Target::FilamentClients] {
        assert_eq!(
            authorize(&host, &forged, target).await,
            Err(StatusCode::UNAUTHORIZED)
        );
    }
    assert!(matches!(
        admin_write(&host, &forged).await,
        Err(ApiError::Status(StatusCode::UNAUTHORIZED))
    ));
}

#[tokio::test]
async fn unreadable_authority_is_not_a_signed_out_or_admitted_session() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let user = signed_in(&host, USER, "user").await;
    assert_eq!(admitted(&host, &user).await, Ok(true));
    match &host.pool {
        Pool::Postgres(pool) => pool.close().await,
        Pool::Sqlite(pool) => pool.close().await,
    }
    assert_eq!(
        admitted(&host, &user).await,
        Err(StatusCode::INTERNAL_SERVER_ERROR)
    );
    assert_eq!(
        authorize(&host, &user, Target::Profile).await,
        Err(StatusCode::INTERNAL_SERVER_ERROR)
    );
    assert!(matches!(
        current(&host, &user).await,
        Err(sqlx::Error::PoolClosed)
    ));
}

#[tokio::test]
async fn a_revoked_browser_cannot_reuse_previously_admitted_write_evidence() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let headers = signed_in(&host, ADMIN, "admin").await;
    let caller = session::checked_session(&host, &headers)
        .await
        .unwrap()
        .unwrap();
    let mut logout = host.pool.begin().await.unwrap();
    assert!(
        browser_sessions::revoke(
            &mut logout,
            caller.installation_id,
            caller.profile_id,
            caller.id,
            Utc::now(),
        )
        .await
        .unwrap()
    );
    logout.commit().await.unwrap();
    let mut write = host.pool.begin().await.unwrap();
    assert!(!hold(&mut write, &caller, Action::Administer).await.unwrap());
}

#[tokio::test]
async fn provider_cookies_use_the_same_binding_for_admission_and_write_rechecks() {
    let database = HostDatabase::start().await;
    let mut host = host(&database.pool);
    let _local = signed_in(&host, USER, "user").await;
    let issuer = "https://identity.workshop.example";
    let link = Query::insert()
        .into_table("profile_sign_ins")
        .columns([
            "issuer",
            "subject",
            "profile_id",
            "provider_name",
            "link_id",
        ])
        .values_panic([
            issuer.into(),
            "fixture-subject".into(),
            USER.into(),
            "Fixture provider".into(),
            LINK.into(),
        ])
        .take();
    query_pool!(&host.pool, link, query_with, execute).unwrap();
    let headers = issued_cookie(
        &host,
        Way::Linked {
            provider: PROVIDER,
            link: LINK,
        },
        USER,
    )
    .await;

    for (providers, expected) in [
        (vec![provider(issuer)], Ok(ForwardedIdentity::User(USER))),
        (vec![], Err(StatusCode::UNAUTHORIZED)),
        (
            vec![provider("https://replacement.workshop.example")],
            Err(StatusCode::UNAUTHORIZED),
        ),
    ] {
        host.providers = providers.into();
        assert_eq!(authorize(&host, &headers, Target::Profile).await, expected);
        let mut tx = host.pool.begin().await.unwrap();
        assert_eq!(
            recheck(&host, &headers, &mut tx, Action::ViewWorkshop)
                .await
                .unwrap(),
            expected.is_ok()
        );
        tx.rollback().await.unwrap();
    }
}

#[tokio::test]
async fn read_only_admission_uses_the_committed_grant_without_waiting_for_a_writer() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let headers = signed_in(&host, USER, "user").await;
    let mut writer = host.pool.begin().await.unwrap();
    let suspend = Query::update()
        .table("profiles")
        .value("suspended", true)
        .and_where(Expr::col("id").eq(USER))
        .take();
    prism3d_host_db::query_tx!(&mut writer, suspend, query_with, execute).unwrap();

    let admitted = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        authorize(&host, &headers, Target::Profile),
    )
    .await
    .expect("read admission does not wait on an uncommitted grant writer");
    assert_eq!(admitted, Ok(ForwardedIdentity::User(USER)));
    writer.commit().await.unwrap();
    assert_eq!(
        authorize(&host, &headers, Target::Profile).await,
        Err(StatusCode::UNAUTHORIZED)
    );
}

#[tokio::test]
async fn invalid_scopes_cannot_change_the_grant_or_expire_a_session() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let admin = signed_in(&host, ADMIN, "admin").await;
    let user = signed_in(&host, USER, "user").await;
    for ids in [vec![Uuid::nil()], vec![PRINTER, PRINTER]] {
        let assignment = Assignment::User {
            version: 0,
            suspended: false,
            printer_ids: Some(ids),
        };
        let result = update(
            State(host.clone()),
            admin.clone(),
            Path(USER),
            Json(assignment),
        )
        .await;
        assert!(matches!(result, Err(ApiError::Refused(_))));
        assert_eq!(
            current(&host, &user).await.unwrap(),
            Some(Access::User {
                profile: USER,
                version: 0,
                printer_ids: None,
            })
        );
    }
}

#[tokio::test]
async fn only_the_current_admin_manages_clients_and_a_stale_cookie_grants_nothing() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let admin = signed_in(&host, ADMIN, "admin").await;
    let mut user = signed_in(&host, USER, "user").await;
    user.extend(ForwardedIdentity::Admin(ADMIN).headers());
    for target in [Target::Inventory, Target::Profile] {
        assert_eq!(
            authorize(&host, &user, target).await,
            Ok(ForwardedIdentity::User(USER))
        );
    }
    assert_eq!(
        authorize(&host, &user, Target::FilamentClients).await,
        Err(StatusCode::FORBIDDEN)
    );
    assert_eq!(
        authorize(&host, &admin, Target::FilamentClients).await,
        Ok(ForwardedIdentity::Admin(ADMIN))
    );
    assert!(matches!(
        admin_write(&host, &user).await,
        Err(ApiError::Status(StatusCode::FORBIDDEN))
    ));

    let assignment = serde_json::from_value(json!({
        "role":"user", "version":0, "suspended":false, "printer_ids":[PRINTER]
    }))
    .unwrap();
    let saved = update(State(host.clone()), admin, Path(USER), Json(assignment))
        .await
        .unwrap();
    assert_eq!(saved, StatusCode::NO_CONTENT);
    assert_eq!(
        authorize(&host, &user, Target::Inventory).await,
        Err(StatusCode::UNAUTHORIZED)
    );
    let grant = access(&host.pool, USER, 1).await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&grant).unwrap(),
        json!({
            "role":"user", "profile":USER, "version":1, "printer_ids":[PRINTER]
        })
    );
    assert!(grant.allows(Action::Assign { printer: PRINTER }));
    assert!(!grant.allows(Action::Assign {
        printer: Uuid::from_u128(31)
    }));
}

#[tokio::test]
async fn an_outdated_self_edit_and_a_last_admin_refusal_have_distinct_recovery() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let admin = signed_in(&host, ADMIN, "admin").await;
    for (version, expected) in [(1, "stale_access"), (0, "last_admin")] {
        let edit = Assignment::User {
            version,
            printer_ids: Some(vec![]),
            suspended: false,
        };
        let reply = update(State(host.clone()), admin.clone(), Path(ADMIN), Json(edit)).await;
        assert!(
            matches!(reply, Err(ApiError::CodedStatus { status: StatusCode::CONFLICT, code }) if code == expected)
        );
        assert_eq!(
            current(&host, &admin).await.unwrap(),
            Some(Access::Admin {
                profile: ADMIN,
                version: 0
            })
        );
    }
}

#[tokio::test]
async fn suspension_is_separate_from_role_and_cannot_disable_the_last_admin() {
    let database = HostDatabase::start().await;
    let host = host(&database.pool);
    let admin = signed_in(&host, ADMIN, "admin").await;
    let suspended = || {
        serde_json::from_value(json!({
            "role":"admin", "version":0, "suspended":true
        }))
        .unwrap()
    };
    assert!(matches!(
        grants::assign(&host, &admin, ADMIN, suspended()).await,
        Err(Error::LastAdmin)
    ));
    let other = Uuid::from_u128(11);
    let other_headers = signed_in(&host, other, "admin").await;
    grants::assign(&host, &admin, other, suspended())
        .await
        .unwrap();
    assert_eq!(admitted(&host, &other_headers).await, Ok(false));
    let roster = serde_json::to_value(roster(&host.pool).await.unwrap()).unwrap();
    assert_eq!(roster[1]["workshop_role"], "admin");
    assert_eq!(roster[1]["suspended"], true);
    assert!(matches!(
        grants::assign(&host, &admin, ADMIN, suspended()).await,
        Err(Error::LastAdmin)
    ));
}

#[test]
fn assignments_require_an_explicit_role_suspension_and_user_scope() {
    for body in [
        json!({"role":"member","version":0,"suspended":false,"printer_ids":null}),
        json!({"role":"suspended","version":0}),
        json!({"role":"user","version":0,"suspended":false}),
        json!({"role":"admin","version":0}),
        json!({"role":"admin","version":0,"suspended":false,"printer_ids":null}),
    ] {
        assert!(serde_json::from_value::<Assignment>(body).is_err());
    }
    for scope in [None, Some(vec![]), Some(vec![PRINTER])] {
        let request = json!({"role":"user","version":0,"suspended":false,"printer_ids":scope});
        let Assignment::User { printer_ids, .. } = serde_json::from_value(request).unwrap() else {
            panic!("expected a User");
        };
        assert_eq!(printer_ids, scope);
    }
}
