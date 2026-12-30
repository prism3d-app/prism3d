//! A hosted sign-in learns which profile it belongs to only at completion.
use super::*;
use crate::database::tests::wait_for_block;
use crate::hosted_approval::linking::{LinkApproval, LinkError, tests::passkey};
use crate::hosted_approval::links::Identity;
use crate::hosted_approval::tests::CUTOFF_TIME;
use crate::hosted_approval::tests::broker::{GITHUB_SUBJECT, HOME_SUBJECT};
use crate::sign_in::permissions::{Error, Grant, change};
use fixture::{cookie, rows, seed_profile};
use prism3d_host_db::Pool;
use reqwest::StatusCode;

async fn other_admin(world: &Fixture) -> HeaderMap {
    seed_profile(&world.home.pool, OTHER_PROFILE, "admin").await;
    passkey(&world.home, OTHER_PROFILE, Mode::Personal, Duration::zero()).await
}

#[tokio::test]
async fn an_offline_grant_edit_retires_pending_requests_for_both_links_only_in_this_workshop() {
    let mut world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_google().await;
    world.link_github().await;
    let (mut google, first) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let (mut github, second) = world
        .returning(false, ProviderEvidence::GitHub, Mode::Personal)
        .await;
    let (mut club, unrelated) = world
        .returning(true, ProviderEvidence::Google, Mode::Shared)
        .await;
    let mut offline = world.home.clone();
    offline.hosted_approvals = None;
    change(&offline, &admin, HOME_PROFILE, 0, Grant::User(Some(vec![])))
        .await
        .unwrap();

    for (request, reply) in [(&mut google, first), (&mut github, second)] {
        assert!(matches!(
            world.complete(request, &reply).await,
            Err(CompletionError::Denied)
        ));
    }
    assert_eq!(rows(&world.home.pool, "hosted_identity_links").await, 2);
    assert_eq!(
        rows(&world.home.pool, "browser_sessions").await,
        1,
        "only the Admin"
    );
    let signed_in = club
        .complete(
            &world.club,
            &unrelated,
            &world.browser,
            &world.tab,
            &HeaderMap::new(),
        )
        .await
        .unwrap();
    let headers = cookie(&signed_in.into_set_cookie());
    assert!(
        checked_session(&world.club, &headers)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn restoration_requires_a_fresh_approval_and_uses_the_restored_grant() {
    let mut world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_google().await;
    let (mut before, old) = world
        .returning(false, ProviderEvidence::Google, Mode::Personal)
        .await;
    change(&world.home, &admin, HOME_PROFILE, 0, Grant::Suspended)
        .await
        .unwrap();
    assert_eq!(rows(&world.home.pool, "hosted_link_cutoffs").await, 1);
    // Place a second operation after suspension, without waiting on the wire clock.
    let earlier = Query::update()
        .table("hosted_link_cutoffs")
        .value("revoked_at", Utc::now() - Duration::seconds(3))
        .take();
    query_pool!(&world.home.pool, earlier, query_with, execute).unwrap();
    let (mut during, waiting) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    change(
        &world.home,
        &admin,
        HOME_PROFILE,
        1,
        Grant::User(Some(vec![])),
    )
    .await
    .unwrap();
    for (request, reply) in [(&mut before, old), (&mut during, waiting)] {
        assert!(matches!(
            world.complete(request, &reply).await,
            Err(CompletionError::Denied)
        ));
    }
    query_pool!(&world.home.pool, earlier, query_with, execute).unwrap();
    let (mut fresh, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let signed_in = world.complete(&mut fresh, &result).await.unwrap();
    let headers = cookie(&signed_in.into_set_cookie());
    let session = checked_session(&world.home, &headers)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(session.profile_id, HOME_PROFILE);
    assert_eq!(session.version, 2);
    assert_eq!(
        authorize(&world.home, &headers, Target::Profile)
            .await
            .unwrap()
            .headers()["x-prism3d-role"],
        "user"
    );
}

#[tokio::test]
async fn an_approval_survives_a_refused_edit_and_a_change_to_another_profile() {
    let mut world = Fixture::start().await;
    world.link_google().await;
    let admin = passkey(&world.home, HOME_PROFILE, Mode::Personal, Duration::zero()).await;
    let (mut pending, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Personal)
        .await;
    assert!(matches!(
        change(&world.home, &admin, HOME_PROFILE, 0, Grant::Suspended).await,
        Err(Error::LastAdmin)
    ));
    assert!(matches!(
        change(&world.home, &admin, HOME_PROFILE, 1, Grant::Admin).await,
        Err(Error::Conflict)
    ));
    seed_profile(&world.home.pool, OTHER_PROFILE, "user").await;
    fixture::link(&world.home, 2, GITHUB_SUBJECT, OTHER_PROFILE).await;
    change(&world.home, &admin, OTHER_PROFILE, 0, Grant::User(None))
        .await
        .unwrap();
    let completed = world.complete(&mut pending, &result).await.unwrap();
    let headers = cookie(&completed.into_set_cookie());
    assert_eq!(
        checked_session(&world.home, &headers)
            .await
            .unwrap()
            .unwrap()
            .profile_id,
        HOME_PROFILE
    );
}

#[tokio::test]
async fn an_approval_started_during_a_postgres_subject_lock_wait_is_retired() {
    let world = Fixture::start().await;
    let Pool::Postgres(pool) = &world.home.pool else {
        return; // SQLite serializes all writers, including approval starts.
    };
    let admin = other_admin(&world).await;
    world.link_google().await;
    let mut db = pool.begin().await.unwrap();
    let blocker = sqlx::query_scalar("select pg_backend_pid()")
        .fetch_one(&mut *db)
        .await
        .unwrap();
    let mut hold = prism3d_host_db::Transaction::Postgres(db);
    let identity = Identity {
        registration_id: Uuid::from_u128(2),
        issuer: configured(&world.home).unwrap().broker.issuer().into(),
        subject: Uuid::from_u128(HOME_SUBJECT),
    };
    let release = Utc::now();
    let start = release - Duration::seconds(2);
    let before_wait = start - Duration::seconds(2);
    assert!(
        identity
            .allows(&mut hold, server_time(before_wait))
            .await
            .unwrap()
    );
    // The signed request clock uses whole seconds. Advance the cutoff clock
    // only once PostgreSQL confirms that the grant edit is actually waiting.
    CUTOFF_TIME
        .scope(std::cell::Cell::new(before_wait), async {
            let edit = change(&world.home, &admin, HOME_PROFILE, 0, Grant::User(None));
            tokio::pin!(edit);
            tokio::select! {
                _ = &mut edit => panic!("edit overtook the held subject lock"),
                observed = wait_for_block(pool, blocker) => observed.unwrap(),
            }
            let mut pending = ReturningApproval::start_at(
                &world.home,
                Mode::Shared,
                &world.browser,
                &world.tab,
                start,
            )
            .await
            .unwrap();
            let result = world.direct_result(
                pending.request(),
                server_time(release),
                ProviderEvidence::Google,
            );
            CUTOFF_TIME.with(|clock| clock.set(release));
            hold.commit().await.unwrap();
            edit.await.unwrap();
            assert!(matches!(
                world.complete(&mut pending, &result).await,
                Err(CompletionError::Denied)
            ));
        })
        .await;
}

#[tokio::test]
async fn no_returning_session_survives_a_concurrent_grant_edit() {
    let mut world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_google().await;
    let (mut pending, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Personal)
        .await;
    let (edited, completed) = tokio::join!(
        change(&world.home, &admin, HOME_PROFILE, 0, Grant::User(None)),
        world.complete(&mut pending, &result),
    );
    edited.unwrap();
    match completed {
        Ok(issued) => {
            let headers = cookie(&issued.into_set_cookie());
            assert!(
                checked_session(&world.home, &headers)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        Err(CompletionError::Denied) => {}
        Err(error) => panic!("unexpected sign-in outcome: {error}"),
    }
}

#[tokio::test]
async fn a_later_edit_prunes_expired_cutoffs_and_records_every_current_identity() {
    let world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_github().await;
    change(&world.home, &admin, HOME_PROFILE, 0, Grant::Admin)
        .await
        .unwrap();
    let pool = &world.home.pool;
    let expire = Query::update()
        .table("hosted_link_cutoffs")
        .value("revoked_at", Utc::now() - Duration::hours(1))
        .take();
    query_pool!(pool, expire, query_with, execute).unwrap();

    // More than one write batch, including a partial final batch.
    let issuer = configured(&world.home).unwrap().broker.issuer();
    let mut links = Query::insert()
        .into_table("hosted_identity_links")
        .columns(["id", "registration_id", "issuer", "subject", "profile_id"])
        .take();
    for _ in 0..257 {
        links.values_panic([
            Uuid::new_v4().into(),
            Uuid::from_u128(2).into(),
            issuer.into(),
            Uuid::new_v4().into(),
            OTHER_PROFILE.into(),
        ]);
    }
    query_pool!(pool, links, query_with, execute).unwrap();
    change(&world.home, &admin, OTHER_PROFILE, 0, Grant::Admin)
        .await
        .unwrap();
    assert_eq!(rows(pool, "hosted_link_cutoffs").await, 257);
}

async fn remove(world: &Fixture, admin: &HeaderMap) -> StatusCode {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = crate::sign_in::routes(world.home.clone());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let removed = reqwest::Client::new()
        .delete(format!(
            "http://{address}/api/people/{HOME_PROFILE}?version=0"
        ))
        .headers(admin.clone())
        .send()
        .await
        .unwrap();
    task.abort();
    removed.status()
}

#[tokio::test]
async fn removing_a_profile_does_not_free_its_identity_for_an_earlier_link_request() {
    let world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_github().await;
    let mut pending = LinkApproval::start(&world.home, &admin, &world.browser, &world.tab)
        .await
        .unwrap();
    let result = world.direct_result(
        pending.request(),
        server_time(Utc::now()),
        ProviderEvidence::GitHub,
    );
    assert_eq!(remove(&world, &admin).await, StatusCode::NO_CONTENT);
    assert!(matches!(
        pending
            .complete(&world.home, &admin, &result, &world.browser, &world.tab)
            .await,
        Err(LinkError::Conflict)
    ));
    assert_eq!(rows(&world.home.pool, "hosted_identity_links").await, 0);
}

#[tokio::test]
async fn a_failed_profile_delete_rolls_back_its_approval_cutoff() {
    let mut world = Fixture::start().await;
    let admin = other_admin(&world).await;
    world.link_google().await;
    let (mut pending, result) = world
        .returning(false, ProviderEvidence::Google, Mode::Shared)
        .await;
    let pool = &world.home.pool;
    // Fail at the final delete, after the revocations have been written.
    match pool {
        Pool::Sqlite(db) => sqlx::query(
            "create table fixture_hold (id blob references profiles(id) on delete restrict)",
        )
        .execute(db)
        .await
        .unwrap()
        .rows_affected(),
        Pool::Postgres(db) => sqlx::query(
            "create table fixture_hold (id uuid references profiles(id) on delete restrict)",
        )
        .execute(db)
        .await
        .unwrap()
        .rows_affected(),
    };
    let hold = Query::insert()
        .into_table("fixture_hold")
        .columns(["id"])
        .values_panic([HOME_PROFILE.into()])
        .take();
    query_pool!(pool, hold, query_with, execute).unwrap();
    assert_eq!(
        remove(&world, &admin).await,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(rows(pool, "hosted_link_cutoffs").await, 0);
    let completed = world.complete(&mut pending, &result).await.unwrap();
    let headers = cookie(&completed.into_set_cookie());
    assert!(
        checked_session(&world.home, &headers)
            .await
            .unwrap()
            .is_some()
    );
}
