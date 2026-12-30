//! Regression coverage for deployment-configured providers, not Prism3D Identity.

use std::sync::atomic::Ordering;

use super::{
    Options, Workshop, admin_cookie, authorize, common, create_invite, fetch, finish,
    header_cookie, join, link, location, passkey_support, people, session_of, workshop_with,
};
use passkey_support::{Authenticator, Browser, setup_code, who};
use reqwest::StatusCode;

#[tokio::test]
async fn provider_form_return_rechecks_the_browser_before_redeeming_an_invitation() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let admin = admin_cookie(&app, provider).await;
    let invite = create_invite(&app, &admin).await;
    let resume = format!("{}/login/invite/return", app.url);
    assert_eq!(
        location(&fetch(resume.clone(), None).await),
        "/login?error=denied"
    );
    for signed_in in [true, false] {
        let start = join(&app, provider, invite["code"].as_str().unwrap(), "Grace").await;
        let (state, browser) = authorize(&start).await;
        let post = |code: &str| {
            common::client()
                .post(format!("{}/login/callback", app.url))
                .header("cookie", &browser)
                .form(&[("state", state.as_str()), ("code", code)])
                .send()
        };
        let large = post(&"x".repeat(4096)).await.unwrap();
        assert_eq!(location(&large), "/login?error=unavailable");
        assert!(!large.headers().contains_key("set-cookie"));
        let redirect = post("good-code").await.unwrap();
        assert_eq!(redirect.status(), StatusCode::SEE_OTHER);
        assert_eq!(location(&redirect), "/login/invite/return");
        let binding = header_cookie(redirect.headers(), "prism3d_invite_return");
        let mut cookies = format!("{browser}; {binding}");
        if signed_in {
            cookies.push_str(&format!("; {admin}"));
        }
        let done = fetch(resume.clone(), Some(&cookies)).await;
        assert_eq!(
            header_cookie(done.headers(), "prism3d_invite_return"),
            "prism3d_invite_return="
        );
        if signed_in {
            assert_eq!(location(&done), "/login?error=signed_in&next=%2Fsettings");
            assert_eq!(done.headers().get_all("set-cookie").iter().count(), 1);
            assert_eq!(
                people(&app, Some(&admin)).await["invites"][0]["id"],
                invite["id"]
            );
        } else {
            assert_eq!(location(&done), "/settings");
            assert_eq!(
                who(&app, Some(session_of(&done))).await.as_deref(),
                Some("Grace")
            );
        }
        let replay = fetch(resume.clone(), Some(&cookies)).await;
        assert_eq!(location(&replay), "/login?error=denied&next=%2Fsettings");
        assert_eq!(replay.headers().get_all("set-cookie").iter().count(), 1);
        assert_eq!(
            header_cookie(replay.headers(), "prism3d_invite_return"),
            "prism3d_invite_return="
        );
    }
}

#[tokio::test]
async fn a_provider_invitation_never_replaces_a_session_started_in_another_tab() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let admin = admin_cookie(&app, provider).await;
    let invite = create_invite(&app, &admin).await;
    let code = invite["code"].as_str().unwrap();
    let post = |origin: &str| {
        common::client()
            .post(format!("{}/login/join", app.url))
            .header("origin", origin)
            .form(&[
                ("provider", provider.to_string()),
                ("name", "Guest".into()),
                ("code", code.into()),
            ])
    };
    let wrong_origin = post("https://other.invalid").send().await.unwrap();
    assert_eq!(location(&wrong_origin), "/login?error=address");
    let signed = post(&app.state.public_url)
        .header("cookie", &admin)
        .send()
        .await
        .unwrap();
    assert_eq!(location(&signed), "/login?error=signed_in");

    let start = join(&app, provider, code, "Grace").await;
    let (state, browser) = authorize(&start).await;
    let callback = format!("{}/login/callback?code=good-code&state={state}", app.url);
    let response = fetch(callback, Some(&format!("{browser}; {admin}"))).await;
    assert_eq!(
        location(&response),
        "/login?error=signed_in&next=%2Fsettings"
    );
    assert!(!response.headers().contains_key("set-cookie"));
    let list = people(&app, Some(&admin)).await;
    assert_eq!(list["people"].as_array().unwrap().len(), 1);
    assert_eq!(list["invites"][0]["id"], invite["id"]);
}

#[tokio::test]
async fn provider_join_ignores_an_old_browser_cookie_after_a_grant_change() {
    let db = common::database().await;
    let Workshop { app, provider, .. } = workshop_with(&db, Options::default()).await;
    let admin = admin_cookie(&app, provider).await;
    let (stale, _, profile) = passkey_support::grace_joins(&app, &admin).await;
    let (status, _) = passkey_support::call(
        &app,
        &admin,
        reqwest::Method::PUT,
        &format!("/api/people/{profile}/access"),
        Some(serde_json::json!({"role":"user","version":0,"suspended":false,"printer_ids":[]})),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(who(&app, Some(stale.clone())).await, None);

    let invite = create_invite(&app, &admin).await;
    let start = common::client()
        .post(format!("{}/login/join", app.url))
        .header("origin", &app.state.public_url)
        .header("cookie", &stale)
        .form(&[
            ("provider", provider.to_string()),
            ("name", "Kai".into()),
            ("code", invite["code"].as_str().unwrap().to_owned()),
        ])
        .send()
        .await
        .unwrap();
    let (state, browser) = authorize(&start).await;
    let callback = format!("{}/login/callback?code=good-code&state={state}", app.url);
    let done = fetch(callback, Some(&format!("{browser}; {stale}"))).await;
    assert_eq!(location(&done), "/");
    assert_eq!(
        who(&app, Some(session_of(&done))).await.as_deref(),
        Some("Kai")
    );
    assert_eq!(
        people(&app, Some(&admin)).await["invites"],
        serde_json::json!([])
    );
}

#[tokio::test]
async fn withdrawing_an_invite_during_direct_provider_sign_in_prevents_enrollment() {
    let db = common::database().await;
    let Workshop {
        app,
        provider,
        issuer,
        ..
    } = workshop_with(&db, Options::default()).await;
    let admin = admin_cookie(&app, provider).await;
    let invite = create_invite(&app, &admin).await;
    let code = invite["code"].as_str().expect("invitation code");
    let started = join(&app, provider, code, "Visitor").await;
    let (state, browser) = authorize(&started).await;

    let invite_id = invite["id"].as_str().expect("invitation ID");
    let withdrawn = common::client()
        .delete(format!("{}/api/people/invites/{invite_id}", app.url))
        .header("cookie", &admin)
        .send()
        .await
        .expect("withdraw invitation");
    assert_eq!(withdrawn.status(), StatusCode::NO_CONTENT);

    let callback = format!("{}/login/callback?code=good-code&state={state}", app.url);
    let refused = fetch(callback, Some(&browser)).await;
    assert_eq!(refused.status(), StatusCode::SEE_OTHER);
    assert_eq!(location(&refused), "/login?error=code&next=%2Fsettings");
    assert!(refused.headers().get("set-cookie").is_none());
    let roster = people(&app, Some(&admin)).await;
    assert_eq!(roster["people"].as_array().expect("people").len(), 1);
    let linked: bool = sqlx::query_scalar(
        "select exists (select from profile_sign_ins where issuer = $1 and subject = 'user-1')",
    )
    .bind(issuer)
    .fetch_one(&db.host_pool)
    .await
    .expect("read configured provider link");
    assert!(!linked);
}

#[tokio::test]
async fn a_direct_provider_outage_does_not_block_existing_or_new_passkey_sessions() {
    let db = common::database().await;
    let Workshop {
        app,
        provider,
        issuer,
        provider_available,
        ..
    } = workshop_with(&db, Options::default()).await;
    let mut original = Browser::new(&app);
    let mut passkey = Authenticator::new(&original.origin);
    assert_eq!(
        original
            .join(&mut passkey, &setup_code(&db).await, "Workshop Admin")
            .await,
        StatusCode::NO_CONTENT
    );
    let provider_profile = link(&db.host_pool, &issuer, "user-1").await;

    let start = || fetch(format!("{}/login/start?provider={provider}", app.url), None);
    let (state, browser) = authorize(&start().await).await;
    provider_available.store(false, Ordering::Relaxed);
    let callback = format!("{}/login/callback?code=good-code&state={state}", app.url);
    let refused = fetch(callback, Some(&browser)).await;
    assert_eq!(refused.status(), StatusCode::SEE_OTHER);
    assert_eq!(location(&refused), "/login?error=denied");
    assert!(refused.headers().get("set-cookie").is_none());

    assert_eq!(
        who(&app, original.session()).await.as_deref(),
        Some("Workshop Admin")
    );
    let mut fresh = Browser::new(&app);
    assert_eq!(fresh.sign_in(&mut passkey).await, StatusCode::NO_CONTENT);
    assert_eq!(
        who(&app, fresh.session()).await.as_deref(),
        Some("Workshop Admin")
    );

    provider_available.store(true, Ordering::Relaxed);
    let retried = finish(&app, &start().await).await;
    let profile = fetch(
        format!("{}/api/session/profile", app.url),
        Some(&session_of(&retried)),
    )
    .await;
    assert_eq!(profile.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        profile.headers()["X-Prism3D-Profile"],
        provider_profile.to_string()
    );
}
