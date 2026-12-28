use super::*;
use crate::cookie::{Way, way_cookie};
use crate::sign_in::{Target, admitted, authorize};
use crate::{ForwardedIdentity, Product};
use serde_json::json;
use test_support::HostDatabase;

const ADMIN: Uuid = Uuid::from_u128(10);
const USER: Uuid = Uuid::from_u128(20);
const PRINTER: Uuid = Uuid::from_u128(30);

fn host(pool: &Pool) -> AppState {
    AppState {
        pool: pool.clone(),
        product: Product::Prism3D,
        grant_fences: GrantFences::default(),
        session_key: [9; 32].into(),
        public_url: "http://localhost".to_string(),
        providers: Default::default(),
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
    let cookie = way_cookie(&host.session_key, Way::Passkey(credential), profile, 0);
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("prism3d_session={cookie}").parse().unwrap(),
    );
    headers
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
