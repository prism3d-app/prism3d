//! Exercise the policy against verified sessions, not role headers or a UI.
#[path = "workshop_permissions/automations.rs"]
mod automations;
mod common;
#[path = "workshop_permissions/maintenance.rs"]
mod maintenance;
#[path = "workshop_permissions/parts.rs"]
mod parts;
mod passkey_support;

use std::time::Duration;

use axum::http::{HeaderMap, header};
use passkey_support::{Authenticator, Browser, ada_in, call, grace_joins, setup_code};
use printer_service::database::Pool;
use prism3d::permissions::{self, Action, Error, Grant, Job};
use reqwest::{Method, StatusCode};
use sea_query::{Expr, ExprTrait, LockType, Query};
use serde_json::{Value, json};
use sqlx::{ConnectOptions, PgPool};
use tokio::process::Command;
use uuid::Uuid;

fn headers(cookie: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, cookie.parse().unwrap());
    headers.insert("X-Prism3D-Role", "admin".parse().unwrap());
    headers.insert(
        "X-Prism3D-Profile",
        Uuid::new_v4().to_string().parse().unwrap(),
    );
    headers
}

async fn preview(app: &common::App, cookie: &str, status: StatusCode) -> Value {
    let response = common::client()
        .get(format!("{}/api/session/permissions", app.url))
        .headers(headers(cookie))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), status);
    if status == StatusCode::OK {
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        return response.json().await.unwrap();
    }
    Value::Null
}

fn id(value: &Value) -> Uuid {
    serde_json::from_value(value["profile"].clone()).unwrap()
}

async fn login(app: &common::App, key: &mut Authenticator) -> String {
    let mut browser = Browser::new(app);
    assert_eq!(
        browser
            .return_with(key, &json!({"remember": true}))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    browser.session().unwrap()
}

#[tokio::test]
async fn ambiguous_sessions_and_unavailable_credentials_never_forward_an_identity() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let check = |cookie: String| {
        common::client()
            .get(format!("{}/api/session/profile", app.url))
            .headers(headers(&cookie))
            .send()
    };
    let ambiguous = format!("{ada}; {ada}");
    let duplicate = check(ambiguous).await.unwrap();
    assert_eq!(duplicate.status(), StatusCode::UNAUTHORIZED);
    assert!(!duplicate.headers().contains_key("x-prism3d-role"));
    assert!(!duplicate.headers().contains_key("x-prism3d-profile"));
    sqlx::query("alter table passkeys rename to unavailable_passkeys")
        .execute(&db.host_pool)
        .await
        .unwrap();
    let failed = check(ada).await.unwrap();
    assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!failed.headers().contains_key("x-prism3d-role"));
    assert!(!failed.headers().contains_key("x-prism3d-profile"));
}

#[tokio::test]
async fn session_decisions_and_private_workshop_data_are_not_reused_between_visitors() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    for path in [
        "session/permissions",
        "session/profile",
        "people",
        "identity-providers",
        "settings/home-assistant",
    ] {
        let reply = common::client()
            .get(format!("{}/api/{path}", app.url))
            .headers(headers(&ada))
            .send()
            .await
            .unwrap();
        assert!(reply.status().is_success(), "{path}");
        assert_eq!(
            reply
                .headers()
                .get(header::CACHE_CONTROL)
                .unwrap_or_else(|| panic!("{path}")),
            "private, no-store",
            "{path}"
        );
    }
}

#[tokio::test]
async fn only_admins_read_the_workshop_sign_in_configuration() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, _, _) = grace_joins(&app, &ada).await;
    for (cookie, status) in [(&grace, 403), (&ada, 200)] {
        let reply = common::client()
            .get(format!("{}/api/identity-providers", app.url))
            .headers(headers(cookie))
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), status);
    }
}

#[tokio::test]
async fn the_proxy_gets_the_verified_role_not_a_browser_header() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, _, profile) = grace_joins(&app, &ada).await;
    let check = |cookie: &str| {
        common::client()
            .get(format!("{}/api/session/profile", app.url))
            .headers(headers(cookie))
            .send()
    };
    let denied = check("").await.unwrap();
    assert_eq!(denied.status(), 401);
    assert!(!denied.headers().contains_key("x-prism3d-profile"));
    assert!(!denied.headers().contains_key("x-prism3d-role"));
    let user = check(&grace).await.unwrap();
    assert_eq!(user.headers()["x-prism3d-role"], "user");
    assert_eq!(user.headers()["x-prism3d-profile"], profile);
    assert_eq!(
        check(&ada).await.unwrap().headers()["x-prism3d-role"],
        "admin"
    );
}

async fn expect_grant_conflict(response: reqwest::Response, code: &str) {
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"code":code})
    );
}

#[tokio::test]
async fn only_an_admin_can_change_grants_and_stale_forms_never_overwrite_new_access() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, mut key, profile) = grace_joins(&app, &ada).await;
    let admin = id(&preview(&app, &ada, StatusCode::OK).await).to_string();
    let change = |cookie: &str, target: &str, grant: Value| {
        common::client()
            .put(format!("{}/api/people/{target}/access", app.url))
            .headers(headers(cookie))
            .json(&grant)
            .send()
    };
    let promote = json!({"role":"admin","suspended":false,"version":0});
    let suspend = json!({"role":"admin","suspended":true,"version":0});
    assert_eq!(
        change("", &profile, promote.clone())
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        change(&grace, &profile, promote.clone())
            .await
            .unwrap()
            .status(),
        403
    );
    let last = change(&ada, &admin, suspend.clone()).await.unwrap();
    expect_grant_conflict(last, "last_admin").await;
    for invalid in [
        json!({"role":"user","version":0,"suspended":false}),
        json!({"role":"user","version":0,"printer_ids":null}),
        json!({"role":"member","version":0,"suspended":false,"printer_ids":null}),
        json!({"role":"guest","version":0,"suspended":false}),
        json!({"role":"suspended","version":0,"suspended":true}),
        json!({"role":"admin","version":0,"suspended":false,"printer_ids":[]}),
    ] {
        assert_eq!(
            change(&ada, &profile, invalid.clone())
                .await
                .unwrap()
                .status(),
            422,
            "{invalid}"
        );
    }
    assert_eq!(change(&ada, &profile, promote).await.unwrap().status(), 204);
    preview(&app, &grace, StatusCode::UNAUTHORIZED).await;
    let stale = change(&ada, &profile, suspend).await.unwrap();
    expect_grant_conflict(stale, "stale_access").await;
    let fresh = login(&app, &mut key).await;
    assert_eq!(preview(&app, &fresh, StatusCode::OK).await["role"], "admin");
    let restrict = json!({"role":"user","suspended":false,"version":1,"printer_ids":[]});
    assert_eq!(
        change(&ada, &profile, restrict).await.unwrap().status(),
        204
    );
    let restricted = login(&app, &mut key).await;
    assert_eq!(
        preview(&app, &restricted, StatusCode::OK).await["printer_ids"],
        json!([])
    );
    assert_eq!(
        change(
            &ada,
            &profile,
            json!({"role":"user","suspended":true,"printer_ids":[],"version":2})
        )
        .await
        .unwrap()
        .status(),
        204
    );
    preview(&app, &restricted, StatusCode::UNAUTHORIZED).await;
}

#[tokio::test]
async fn only_setup_and_invitation_establish_the_initial_roles() {
    let db = common::database().await;
    let app = common::serve(&db).await;
    let fake = headers("prism3d_session=bad");
    assert!(
        permissions::current(&app.host, &fake)
            .await
            .unwrap()
            .is_none()
    );
    preview(&app, "", StatusCode::UNAUTHORIZED).await;
    let mut browser = Browser::new(&app);
    let mut key = Authenticator::new(&browser.origin);
    let code = setup_code(&db).await;
    assert_eq!(
        browser.join(&mut key, &code, "Ada").await,
        StatusCode::NO_CONTENT
    );
    let ada = browser.session().unwrap();
    let setup = preview(&app, &ada, StatusCode::OK).await;
    assert_eq!(setup["role"], "admin");
    preview(&app, "", StatusCode::UNAUTHORIZED).await;
    let (grace, _, profile) = grace_joins(&app, &ada).await;
    let user = preview(&app, &grace, StatusCode::OK).await;
    assert_eq!(
        user,
        json!({"role":"user","profile":profile,"version":0,"printer_ids":null})
    );
    let actor = permissions::current(&app.host, &headers(&grace))
        .await
        .unwrap()
        .unwrap();
    assert!(actor.allows(Action::Submit));
    assert!(actor.allows(Action::MaintainInventory));
    assert!(actor.allows(Action::ManageRequest {
        submitter: id(&user)
    }));
    assert!(!actor.allows(Action::ManageRequest {
        submitter: id(&setup)
    }));
    let printer = Uuid::new_v4();
    assert!(actor.allows(Action::Operate {
        printer,
        job: Job::SubmittedBy(id(&user))
    }));
    assert!(!actor.allows(Action::Operate {
        printer,
        job: Job::SubmittedBy(id(&setup))
    }));
    assert!(!actor.allows(Action::Operate {
        printer,
        job: Job::Observed
    }));
    let admin = permissions::current(&app.host, &headers(&ada))
        .await
        .unwrap()
        .unwrap();
    assert!(admin.allows(Action::Operate {
        printer,
        job: Job::Observed
    }));
    assert!(admin.allows(Action::Personal(id(&setup))));
    assert!(!admin.allows(Action::Personal(id(&user))));
}

#[tokio::test]
async fn scoped_access_revokes_sessions_and_rechecks_the_actor_and_target_version() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, mut key, profile) = grace_joins(&app, &ada).await;
    let target = Uuid::parse_str(&profile).unwrap();
    let actor = headers(&ada);
    let printer = Uuid::new_v4();
    assert!(matches!(
        permissions::change(&app.host, &headers(&grace), target, 0, Grant::Admin).await,
        Err(Error::Denied)
    ));
    let grant = Grant::User(Some(vec![printer]));
    permissions::change(&app.host, &actor, target, 0, grant)
        .await
        .unwrap();
    preview(&app, &grace, StatusCode::UNAUTHORIZED).await;
    assert!(matches!(
        permissions::change(&app.host, &actor, target, 0, Grant::Admin).await,
        Err(Error::Conflict)
    ));
    let fresh = login(&app, &mut key).await;
    let access = permissions::current(&app.host, &headers(&fresh))
        .await
        .unwrap()
        .unwrap();
    assert!(access.allows(Action::Operate {
        printer,
        job: Job::Idle
    }));
    assert!(!access.allows(Action::Operate {
        printer: Uuid::new_v4(),
        job: Job::Idle
    }));
    permissions::change(&app.host, &actor, target, 1, Grant::Suspended)
        .await
        .unwrap();
    preview(&app, &fresh, StatusCode::UNAUTHORIZED).await;
    let mut suspended = Browser::new(&app);
    assert_eq!(suspended.sign_in(&mut key).await, StatusCode::FORBIDDEN);
    permissions::change(&app.host, &actor, target, 2, Grant::User(Some(vec![])))
        .await
        .unwrap();
    preview(&app, &fresh, StatusCode::UNAUTHORIZED).await;
    let session = login(&app, &mut key).await;
    let restored = preview(&app, &session, StatusCode::OK).await;
    assert_eq!(restored["printer_ids"], json!([]));
    assert_eq!(restored["version"], 3);
}

#[tokio::test]
async fn a_user_can_learn_one_persons_name_and_nothing_more() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let admin = id(&preview(&app, &ada, StatusCode::OK).await);
    let (grace, _, _) = grace_joins(&app, &ada).await;
    let path = format!("/api/people/{admin}/name");
    for session in [&ada, &grace] {
        let answer = call(&app, session, Method::GET, &path, None).await;
        assert_eq!(answer, (StatusCode::OK, json!({"name":"Ada"})));
    }
    let nobody = format!("/api/people/{}/name", Uuid::new_v4());
    let (status, _) = call(&app, &grace, Method::GET, &nobody, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let anonymous = || common::client().get(format!("{}{path}", app.url)).send();
    let stranger = anonymous().await.unwrap();
    assert_eq!(stranger.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn removal_observes_a_grant_change_committed_while_waiting_for_the_roster() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, profile) = grace_joins(&app, &ada).await;
    let target = Uuid::parse_str(&profile).unwrap();
    let mut edit = db.host_pool.begin().await.unwrap();
    let blocker =
        sqlx::query_scalar("select pg_backend_pid() from profiles where id=$1 for update")
            .bind(target)
            .fetch_one(&mut *edit)
            .await
            .unwrap();

    let path = format!("/api/people/{target}?version=0");
    let removal = call(&app, &ada, Method::DELETE, &path, None);
    let finish_edit = async {
        wait_for_lock(&db.host_pool, blocker).await;
        sqlx::query("update profiles set workshop_role='admin', access_version=1 where id=$1")
            .bind(target)
            .execute(&mut *edit)
            .await
            .unwrap();
        edit.commit().await.unwrap();
    };
    let (reply, ()) = tokio::join!(removal, finish_edit);
    assert_eq!(
        reply,
        (StatusCode::CONFLICT, json!({"code":"stale_access"}))
    );

    let grace = login(&app, &mut key).await;
    assert_eq!(
        preview(&app, &grace, StatusCode::OK).await,
        json!({"profile":target,"version":1,"role":"admin"})
    );
}

#[tokio::test]
async fn two_simultaneous_self_demotions_preserve_one_usable_admin() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let a = id(&preview(&app, &ada, StatusCode::OK).await);
    let (_, mut key, profile) = grace_joins(&app, &ada).await;
    let b = Uuid::parse_str(&profile).unwrap();
    let remove = format!("/api/people/{a}?version=0");
    assert_eq!(
        call(&app, &ada, Method::DELETE, &remove, None).await,
        (StatusCode::CONFLICT, json!({"code":"last_admin"}))
    );
    let first = headers(&ada);
    assert!(matches!(
        permissions::change(&app.host, &first, a, 0, Grant::Suspended).await,
        Err(Error::LastAdmin)
    ));
    permissions::change(&app.host, &first, b, 0, Grant::Admin)
        .await
        .unwrap();
    let grace = login(&app, &mut key).await;
    let second = headers(&grace);
    let (one, two) = tokio::join!(
        permissions::change(&app.host, &first, a, 0, Grant::User(None)),
        permissions::change(&app.host, &second, b, 1, Grant::User(None))
    );
    assert!(matches!(
        (one, two),
        (Ok(()), Err(Error::LastAdmin)) | (Err(Error::LastAdmin), Ok(()))
    ));
    assert_eq!(admins(&db.host_pool).await.len(), 1);
}

#[tokio::test]
async fn a_machines_delete_holds_its_host_grant_until_the_write_finishes() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (grace, mut key, profile) = grace_joins(&app, &ada).await;
    let profile = Uuid::parse_str(&profile).unwrap();
    permissions::change(&app.host, &headers(&ada), profile, 0, Grant::Admin)
        .await
        .unwrap();
    preview(&app, &grace, StatusCode::UNAUTHORIZED).await;
    let grace = login(&app, &mut key).await;
    let printer = registered_printer(&db.pool).await;
    let mut gate = db.pool.begin().await.unwrap();
    let blocker = if db.pool.postgres().is_some() {
        let lock = Query::select()
            .column("id")
            .expr(Expr::cust("pg_backend_pid()"))
            .from("printers")
            .and_where(Expr::col("id").eq(printer))
            .lock(LockType::Update)
            .take();
        let (locked, pid): (Uuid, i32) =
            printer_service::query_tx!(&mut gate, lock, query_as_with, fetch_one).unwrap();
        assert_eq!(locked, printer);
        Some(pid)
    } else {
        None
    };

    let mut deletion = tokio::spawn(delete_printer(app.clone(), grace.clone(), printer));
    let grant = tokio::select! {
        result = &mut deletion => panic!("deletion finished before Machines unlocked: {result:?}"),
        pid = wait_for_delete_fence(&db, blocker) => pid,
    };
    let mut demotion = tokio::spawn({
        let host = app.host.clone();
        async move { permissions::change(&host, &headers(&ada), profile, 1, Grant::User(None)).await }
    });
    tokio::select! {
        result = &mut deletion => panic!("deletion finished with Machines locked: {result:?}"),
        result = &mut demotion => panic!("demotion finished with Machines locked: {result:?}"),
        () = wait_for_lock(&db.host_pool, grant) => {}
    }
    gate.commit().await.unwrap();

    assert_eq!(deletion.await.unwrap(), StatusCode::NO_CONTENT);
    demotion.await.unwrap().unwrap();
    assert!(!printer_is_registered(&db.pool, printer).await);
    assert_eq!(
        delete_printer(app, grace, printer).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn a_machines_delete_waiting_on_its_host_credential_is_refused_after_revocation() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let profile = id(&preview(&app, &ada, StatusCode::OK).await);
    let printer = registered_printer(&db.pool).await;
    let mut gate = db.host_pool.begin().await.unwrap();
    let blocker =
        sqlx::query_scalar("select pg_backend_pid() from passkeys where profile_id=$1 for update")
            .bind(profile)
            .fetch_one(&mut *gate)
            .await
            .unwrap();

    let deletion = tokio::spawn(delete_printer(app, ada, printer));
    wait_for_lock(&db.host_pool, blocker).await;
    sqlx::query("delete from passkeys where profile_id=$1")
        .bind(profile)
        .execute(&mut *gate)
        .await
        .unwrap();
    gate.commit().await.unwrap();

    assert_eq!(deletion.await.unwrap(), StatusCode::FORBIDDEN);
    assert!(printer_is_registered(&db.pool, printer).await);
}

async fn registered_printer(pool: &Pool) -> Uuid {
    let printer = Uuid::new_v4();
    crate::machines_sql!(
        pool,
        sqlx::query(
            "insert into printers(id,name,address) values($1,'Retiring','http://127.0.0.1:9')"
        )
        .bind(printer),
        execute
    )
    .unwrap();
    printer
}

async fn delete_printer(app: common::App, cookie: String, printer: Uuid) -> StatusCode {
    call(
        &app,
        &cookie,
        Method::DELETE,
        &format!("/api/printers/{printer}"),
        None,
    )
    .await
    .0
}

async fn printer_is_registered(pool: &Pool, printer: Uuid) -> bool {
    crate::machines_sql!(
        pool,
        sqlx::query_scalar(
            "select exists(select 1 from printers where id=$1 and address is not null)"
        )
        .bind(printer),
        fetch_one
    )
    .unwrap()
}

async fn wait_for_delete_fence(db: &common::Database, blocker: Option<i32>) -> i32 {
    if let Some(pid) = blocker {
        wait_for_lock(db.pool.postgres().unwrap(), pid).await;
    }

    // Admission also briefly locks the profile. Only the write fence holds both
    // profile and passkey locks in one transaction while waiting on Machines.
    // This is observable on Host even when Machines uses SQLite.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(pid) = sqlx::query_scalar(
                "select a.pid from pg_stat_activity a join pg_locks l on l.pid=a.pid
                 where a.datname=current_database() and a.state='idle in transaction'
                   and l.granted and l.mode='RowShareLock'
                   and l.relation in ('profiles'::regclass, 'passkeys'::regclass)
                 group by a.pid having count(distinct l.relation)=2",
            )
            .fetch_optional(&db.host_pool)
            .await
            .unwrap()
            {
                return pid;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("deletion holds its Host grant while Machines is locked")
}

async fn wait_for_lock(pool: &PgPool, blocker: i32) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !sqlx::query_scalar::<_, bool>(
            "select exists(select from pg_stat_activity
             where datname=current_database() and wait_event_type='Lock'
               and $1 = any(pg_blocking_pids(pid)))",
        )
        .bind(blocker)
        .fetch_one(pool)
        .await
        .unwrap()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the operation waits in its owner's database");
}

#[tokio::test]
async fn demotion_during_enrollment_withdraws_invites_and_device_codes() {
    let db = common::database().await;
    let (app, _, ada) = ada_in(&db).await;
    let (_, mut key, profile) = grace_joins(&app, &ada).await;
    let target = profile.parse().unwrap();
    let actor = headers(&ada);
    permissions::change(&app.host, &actor, target, 0, Grant::Admin)
        .await
        .unwrap();
    let grace = login(&app, &mut key).await;
    let mut invite = Browser::new(&app);
    let mut device = Browser::new(&app);
    let mut joining = Authenticator::new(&invite.origin);
    let mut adding = Authenticator::new(&device.origin);
    let (_, invitation) = call(&app, &grace, Method::POST, "/api/people/invites", None).await;
    let (_, code) = call(&app, &grace, Method::POST, "/api/people/device-code", None).await;
    let (_, join_options) = invite
        .post(
            "/login/passkey/join/options",
            &json!({"code":invitation["code"],"name":"Another"}),
        )
        .await;
    let (_, add_options) = device
        .post("/login/passkey/add/options", &json!({"code":code["code"]}))
        .await;

    permissions::change(&app.host, &actor, target, 1, Grant::User(None))
        .await
        .unwrap();
    let registration = json!({"credential":joining.create(&join_options)});
    let addition = json!({"credential":adding.create(&add_options)});
    assert_eq!(
        invite.post("/login/passkey/join", &registration).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        device.post("/login/passkey/add", &addition).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        permissions::roster(&db.host_store()).await.unwrap().len(),
        2
    );
    let after = login(&app, &mut key).await;
    assert_eq!(preview(&app, &after, StatusCode::OK).await["role"], "user");
}

async fn admins(pool: &PgPool) -> Vec<Uuid> {
    sqlx::query_scalar("select id from profiles where workshop_role='admin' and not suspended")
        .fetch_all(pool)
        .await
        .unwrap()
}

fn permissions_command(args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_prism3d"));
    cmd.env_clear()
        .env("RUST_LOG", "off")
        .arg("permissions")
        .args(args);
    if let Some(path) = std::env::var_os("LLVM_PROFILE_FILE") {
        cmd.env("LLVM_PROFILE_FILE", path);
    }
    cmd
}

async fn command(host_pool: &PgPool, args: &[&str]) -> std::process::Output {
    permissions_command(args)
        .env(
            "DATABASE_URL",
            host_pool.connect_options().to_url_lossy().as_str(),
        )
        .output()
        .await
        .unwrap()
}

#[tokio::test]
async fn deployment_permissions_lists_only_profiles_from_the_host_store() {
    let db = common::database().await;
    let profile = common::add_profile(&db.host_pool, "Mira").await;
    let listed = command(&db.host_pool, &["list"]).await;
    assert!(listed.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&listed.stdout).unwrap(),
        json!([{"id": profile, "name": "Mira", "workshop_role": "user",
                "suspended": false, "printer_ids": null}]),
    );

    let wrong_owner = match &db.pool {
        Pool::Postgres(pool) => command(pool, &["list"]).await,
        Pool::Sqlite(pool) => permissions_command(&["list"])
            .env(
                "PRISM3D_HOST_SQLITE_PATH",
                pool.connect_options().get_filename(),
            )
            .output()
            .await
            .unwrap(),
    };
    assert_eq!(wrong_owner.status.code(), Some(1));
    assert!(wrong_owner.stdout.is_empty());
}

#[tokio::test]
async fn deployment_cannot_nominate_an_existing_user_as_admin() {
    let db = common::database().await;
    let profile = common::add_profile(&db.host_pool, "Mira").await;
    let nominated = command(&db.host_pool, &["nominate", &profile.to_string()]).await;
    assert_eq!(nominated.status.code(), Some(1));
    assert!(admins(&db.host_pool).await.is_empty());
}

#[tokio::test]
async fn deployment_permissions_does_not_guess_an_unknown_command() {
    let host = test_support::host_database().await;
    let rejected = command(&host.pool, &["recover"]).await;
    assert_eq!(rejected.status.code(), Some(1));
    let codes: i64 = sqlx::query_scalar("select count(*) from join_codes")
        .fetch_one(&host.pool)
        .await
        .unwrap();
    assert_eq!(codes, 0);
}

#[tokio::test]
async fn deployment_recovery_only_creates_a_new_admin_once() {
    let db = common::database().await;
    assert!(
        !command(&db.host_pool, &["recover-admin"])
            .await
            .status
            .success()
    );
    let existing = common::add_profile(&db.host_pool, "Old").await;
    let old = command(&db.host_pool, &["recover-admin"]).await;
    let new = command(&db.host_pool, &["recover-admin"]).await;
    assert!(old.status.success() && new.status.success());
    let app = common::serve(&db).await;
    let mut browser = Browser::new(&app);
    let mut key = Authenticator::new(&browser.origin);
    let expired = std::str::from_utf8(&old.stdout).unwrap().trim();
    assert_eq!(
        browser.join(&mut key, expired, "Wrong").await,
        StatusCode::CONFLICT
    );
    let code = std::str::from_utf8(&new.stdout).unwrap().trim();
    assert_eq!(browser.add(&mut key, code).await, StatusCode::CONFLICT);
    assert_eq!(
        browser.join(&mut key, code, "New").await,
        StatusCode::NO_CONTENT
    );
    let admin = preview(&app, &browser.session().unwrap(), StatusCode::OK).await;
    assert_eq!(admin["role"], "admin");
    assert_ne!(id(&admin), existing);
    assert_eq!(admins(&db.host_pool).await, [id(&admin)]);
    assert_eq!(
        browser.join(&mut key, code, "Again").await,
        StatusCode::CONFLICT
    );
}
