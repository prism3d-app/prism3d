use serde_json::json;

use super::*;

const LIST: &str = "/api/session/browsers";
const REVOKE: &str = "/api/session/browsers/revoke";

impl Workshop {
    async fn browsers(&self, caller: &Issued) -> Value {
        let reply = self
            .request(Method::GET, LIST, caller)
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        assert_eq!(reply.headers()[header::CACHE_CONTROL], "private, no-store");
        assert!(!reply.headers().contains_key(header::SET_COOKIE));
        reply.json().await.unwrap()
    }

    async fn revoke(&self, caller: &Issued, request: Value) -> StatusCode {
        let reply = self
            .request(Method::POST, REVOKE, caller)
            .header(header::ORIGIN, ORIGIN)
            .header(ACTION_HEADER, "sign-out-others")
            .json(&request)
            .send()
            .await
            .unwrap();
        assert!(!reply.headers().contains_key(header::SET_COOKIE));
        let status = reply.status();
        let expected = match status {
            StatusCode::UNAUTHORIZED => "signed_out",
            StatusCode::FORBIDDEN => "fresh_sign_in",
            StatusCode::CONFLICT => "browser_list_changed",
            StatusCode::NO_CONTENT => return status,
            unexpected => panic!("unexpected sign-out status: {unexpected}"),
        };
        assert_eq!(reply.json::<Value>().await.unwrap()["code"], expected);
        status
    }

    async fn other_person(&self) -> Issued {
        let profile = Uuid::from_u128(11);
        let key = Uuid::from_u128(12);
        save_person(&self.host.pool, profile, key).await;
        self.issue_for(Mode::Personal, Duration::zero(), profile, Way::Passkey(key))
            .await
    }
}

fn one(caller: &Issued, target: &Issued) -> Value {
    json!({"current":caller.record.id, "scope":"one", "id":target.record.id})
}

fn all(caller: &Issued, targets: &[&Issued]) -> Value {
    let ids: Vec<_> = targets.iter().map(|issued| issued.record.id).collect();
    json!({"current":caller.record.id, "scope":"all", "ids":ids})
}

#[tokio::test]
async fn a_direct_provider_must_still_match_the_configured_issuer_and_exact_link() {
    let mut workshop = Workshop::start().await;
    let owner = workshop.issue(Mode::Personal, Duration::zero()).await;
    let providers = crate::sign_in::read_providers(
        "[providers.team]\npreset='google'\nclient_id='fixture'\nclient_secret_env='FIXTURE'",
        &crate::sign_in::Secrets {
            env: &|_| Some("fixture".into()),
            file: &|_| unreachable!(),
        },
    )
    .unwrap();
    let provider = &providers[0];
    let link = Uuid::from_u128(81);
    let insert = Query::insert()
        .into_table("profile_sign_ins")
        .columns([
            "profile_id",
            "link_id",
            "issuer",
            "subject",
            "provider_name",
        ])
        .values_panic([
            PROFILE.into(),
            link.into(),
            provider.issuer().into(),
            "private".into(),
            "Team".into(),
        ])
        .take();
    query_pool!(&workshop.host.pool, insert, query_with, execute).unwrap();
    let way = Way::Linked {
        provider: provider.id,
        link,
    };
    let linked = workshop
        .issue_for(Mode::Personal, Duration::zero(), PROFILE, way)
        .await;
    assert_eq!(workshop.browsers(&owner).await["others"], json!([]));
    workshop.server.abort();
    workshop.host.providers = providers.into();
    (workshop.url, workshop.server) = serve(workshop.host.clone()).await;
    let list = workshop.browsers(&owner).await;
    assert_eq!(list["others"][0]["label"], "Team");
    assert_eq!(list["others"][0]["id"], json!(linked.record.id));
    assert_eq!(
        workshop.revoke(&linked, one(&linked, &owner)).await,
        StatusCode::FORBIDDEN
    );
    let change = Query::update()
        .table("profile_sign_ins")
        .value("issuer", "https://other.example")
        .take();
    query_pool!(&workshop.host.pool, change, query_with, execute).unwrap();
    assert_eq!(workshop.browsers(&owner).await["others"], json!([]));
}

#[tokio::test]
async fn list_is_self_only_and_shared_browsers_only_see_themselves() {
    let workshop = Workshop::start().await;
    let owner = workshop.issue(Mode::Personal, Duration::hours(3)).await;
    let shared = workshop.issue(Mode::Shared, Duration::minutes(3)).await;
    workshop.other_person().await;
    workshop.issue(Mode::Shared, Duration::minutes(16)).await;
    workshop
        .issue_for(
            Mode::Personal,
            Duration::zero(),
            PROFILE,
            Way::Passkey(Uuid::nil()),
        )
        .await;
    let list = workshop.browsers(&owner).await;
    let temporary = workshop.browsers(&shared).await;
    let signed_in = &list["current"]["created_at"];
    let created: DateTime<Utc> = signed_in.as_str().unwrap().parse().unwrap();
    assert_eq!(
        created.timestamp_micros(),
        (owner.record.absolute_deadline - Duration::days(14)).timestamp_micros()
    );
    let deadline: DateTime<Utc> = list["current"]["deadline"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        deadline.timestamp_micros(),
        owner.record.absolute_deadline.timestamp_micros()
    );
    assert_eq!(
        list,
        json!({
            "current": {"id":owner.record.id, "label":"Fixture passkey", "mode":"personal",
                "created_at":signed_in, "deadline":deadline},
            "others":[temporary["current"]]
        })
    );
    assert_eq!(temporary["others"], json!([]));
    assert_eq!(temporary["current"]["id"], json!(shared.record.id));
    let idle: DateTime<Utc> = temporary["current"]["deadline"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        idle.timestamp_micros(),
        shared.record.idle_deadline.unwrap().timestamp_micros()
    );
}

#[tokio::test]
async fn ending_one_or_all_other_sessions_keeps_the_cookie_and_synced_passkey() {
    let workshop = Workshop::start().await;
    let owner = workshop.issue(Mode::Personal, Duration::zero()).await;
    let before = workshop.status(&owner).await;
    let other = workshop.other_person().await;
    let a = workshop.issue(Mode::Personal, Duration::hours(1)).await;
    let b = workshop.issue(Mode::Shared, Duration::minutes(2)).await;
    let c = workshop.issue(Mode::Personal, Duration::hours(2)).await;
    assert_eq!(
        workshop.revoke(&owner, one(&owner, &a)).await,
        StatusCode::NO_CONTENT
    );
    let remaining = workshop.browsers(&owner).await;
    assert_eq!(remaining["others"].as_array().unwrap().len(), 2);
    assert_eq!(remaining["others"][0]["id"], json!(b.record.id));
    assert_eq!(
        workshop.revoke(&owner, all(&owner, &[&c, &b])).await,
        StatusCode::NO_CONTENT
    );
    for signed_out in [&a, &b, &c] {
        let reply = workshop
            .request(Method::GET, LIST, signed_out)
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(reply.json::<Value>().await.unwrap()["code"], "signed_out");
    }
    assert_eq!(workshop.status(&owner).await, before);
    assert_eq!(workshop.browsers(&owner).await["others"], json!([]));
    assert_eq!(workshop.status(&other).await["mode"], "personal");
}

#[tokio::test]
async fn a_stale_confirmation_cannot_end_a_new_session_or_a_different_profile() {
    let workshop = Workshop::start().await;
    let owner = workshop.issue(Mode::Personal, Duration::zero()).await;
    let other = workshop.other_person().await;
    let first = workshop.issue(Mode::Personal, Duration::minutes(1)).await;
    let later = workshop.issue(Mode::Personal, Duration::zero()).await;
    for change in [
        one(&owner, &owner),
        one(&owner, &other),
        one(&later, &first),
        all(&owner, &[&first]),
        all(&owner, &[&first, &first]),
        all(&owner, &[&first, &other]),
    ] {
        assert_eq!(workshop.revoke(&owner, change).await, StatusCode::CONFLICT);
    }
    assert_eq!(
        workshop.browsers(&owner).await["others"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(workshop.status(&other).await["mode"], "personal");
    assert_eq!(
        workshop.revoke(&owner, one(&owner, &first)).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workshop.revoke(&owner, one(&owner, &first)).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        workshop.revoke(&first, one(&first, &owner)).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn ending_other_browsers_needs_a_fresh_personal_passkey_and_same_origin_action() {
    let workshop = Workshop::start().await;
    let owner = workshop.issue(Mode::Personal, Duration::zero()).await;
    let stale = workshop.issue(Mode::Personal, Duration::minutes(6)).await;
    let shared = workshop.issue(Mode::Shared, Duration::zero()).await;
    for denied in [&stale, &shared] {
        assert_eq!(
            workshop.revoke(denied, one(denied, &owner)).await,
            StatusCode::FORBIDDEN
        );
    }
    let request = || {
        workshop
            .request(Method::POST, REVOKE, &owner)
            .json(&one(&owner, &stale))
    };
    for attempt in [
        request().header(header::ORIGIN, ORIGIN),
        request()
            .header(ACTION_HEADER, "sign-out-others")
            .header(header::ORIGIN, "https://other.example"),
        request()
            .header(header::ORIGIN, ORIGIN)
            .header(ACTION_HEADER, EXTEND),
    ] {
        let reply = attempt.send().await.unwrap();
        assert_eq!(reply.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            reply.json::<Value>().await.unwrap()["code"],
            "invalid_action"
        );
    }
    assert_eq!(workshop.status(&stale).await["mode"], "personal");
    assert_eq!(workshop.status(&owner).await["mode"], "personal");
}

#[tokio::test]
async fn a_grant_change_hides_old_browsers_even_when_the_passkey_is_still_valid() {
    let workshop = Workshop::start().await;
    let old = workshop.issue(Mode::Personal, Duration::zero()).await;
    let change = Query::update()
        .table("profiles")
        .value("access_version", 1)
        .and_where(Expr::col("id").eq(PROFILE))
        .take();
    query_pool!(&workshop.host.pool, change, query_with, execute).unwrap();
    let fresh = workshop.issue(Mode::Personal, Duration::zero()).await;
    assert_eq!(workshop.browsers(&fresh).await["others"], json!([]));
    assert_eq!(
        workshop.revoke(&old, one(&old, &fresh)).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(workshop.status(&fresh).await["mode"], "personal");
}

#[tokio::test]
async fn simultaneous_attempts_to_sign_each_other_out_have_one_winner() {
    let workshop = Workshop::start().await;
    let a = workshop.issue(Mode::Personal, Duration::zero()).await;
    let b = workshop.issue(Mode::Personal, Duration::zero()).await;
    let (first, second) = tokio::join!(
        workshop.revoke(&a, one(&a, &b)),
        workshop.revoke(&b, one(&b, &a)),
    );
    let mut results = [first, second];
    results.sort();
    assert_eq!(results, [StatusCode::NO_CONTENT, StatusCode::UNAUTHORIZED]);
}
