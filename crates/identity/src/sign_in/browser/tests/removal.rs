//! The version is a precondition, not permission to remove a profile.
use super::*;
use serde_json::json;

const SECOND: Uuid = Uuid::from_u128(3);
const SECOND_KEY: Uuid = Uuid::from_u128(4);
const TARGET: Uuid = Uuid::from_u128(5);
const TARGET_KEY: Uuid = Uuid::from_u128(6);

async fn admins() -> (Workshop, Issued, Issued) {
    let workshop = Workshop::start().await;
    save_person(&workshop.host.pool, SECOND, SECOND_KEY).await;
    let promote = Query::update()
        .table("profiles")
        .value("workshop_role", "admin")
        .take();
    query_pool!(&workshop.host.pool, promote, query_with, execute).unwrap();
    save_person(&workshop.host.pool, TARGET, TARGET_KEY).await;
    let first = workshop.issue(Mode::Personal, Duration::zero()).await;
    let second = workshop
        .issue_for(
            Mode::Personal,
            Duration::zero(),
            SECOND,
            Way::Passkey(SECOND_KEY),
        )
        .await;
    (workshop, first, second)
}

#[tokio::test]
async fn a_competing_admin_change_requires_a_new_removal_review() {
    let (workshop, first, second) = admins().await;
    let target = format!("/api/people/{TARGET}");
    let review = workshop.request(Method::DELETE, &format!("{target}?version=0"), &first);
    let update = workshop
        .request(Method::PUT, &format!("{target}/access"), &second)
        .json(&json!({"role":"user", "suspended":false, "printer_ids":[], "version":0}))
        .send()
        .await
        .unwrap();
    assert_eq!(update.status(), StatusCode::NO_CONTENT);
    let current = workshop
        .issue_for(
            Mode::Personal,
            Duration::zero(),
            TARGET,
            Way::Passkey(TARGET_KEY),
        )
        .await;
    let stale = review.send().await.unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<Value>().await.unwrap(),
        json!({"code":"stale_access"})
    );
    let grant = workshop
        .request(Method::GET, "/api/session/permissions", &current)
        .send()
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::OK);
    assert_eq!(
        grant.json::<Value>().await.unwrap(),
        json!({
            "profile":TARGET, "version":1, "role":"user", "printer_ids":[]
        })
    );
    let reviewed = format!("{target}?version=1");
    let shared = workshop.issue(Mode::Shared, Duration::zero()).await;
    for (actor, status) in [
        (&current, StatusCode::FORBIDDEN),
        (&shared, StatusCode::FORBIDDEN),
        (&first, StatusCode::NO_CONTENT),
        (&first, StatusCode::NOT_FOUND),
    ] {
        let reply = workshop
            .request(Method::DELETE, &reviewed, actor)
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), status);
    }
    let ended = workshop
        .request(Method::GET, ROUTE, &current)
        .send()
        .await
        .unwrap();
    assert_eq!(ended.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn simultaneous_self_removals_leave_one_usable_admin() {
    let (workshop, first, second) = admins().await;
    let leave = |id: Uuid, actor: &Issued| {
        let path = format!("/api/people/{id}?version=0");
        workshop.request(Method::DELETE, &path, actor).send()
    };
    let (a, b) = tokio::try_join!(leave(PROFILE, &first), leave(SECOND, &second)).unwrap();
    let (removed, blocked, remaining) = if a.status() == StatusCode::NO_CONTENT {
        (a, b, &second)
    } else {
        (b, a, &first)
    };
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    assert_eq!(blocked.status(), StatusCode::CONFLICT);
    assert_eq!(
        blocked.json::<Value>().await.unwrap(),
        json!({"code":"last_admin"})
    );
    let grant = workshop
        .request(Method::GET, "/api/session/permissions", remaining)
        .send()
        .await
        .unwrap();
    assert_eq!(grant.status(), StatusCode::OK);
    assert_eq!(grant.json::<Value>().await.unwrap()["role"], "admin");
}

#[tokio::test]
async fn removal_needs_one_valid_version_even_when_the_current_version_is_zero() {
    let (workshop, admin, _) = admins().await;
    for query in [
        "",
        "?version=",
        "?version=-1",
        "?version=0&version=1",
        "?version=invalid",
    ] {
        let url = format!("/api/people/{TARGET}{query}");
        let response = workshop
            .request(Method::DELETE, &url, &admin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{query}");
    }
    assert_eq!(
        permissions::version(&workshop.host.pool, TARGET)
            .await
            .unwrap(),
        Some(0)
    );
}
