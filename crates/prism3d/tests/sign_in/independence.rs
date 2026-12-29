//! Regression coverage for deployment-configured providers, not Prism3D Identity.

use std::sync::atomic::Ordering;

use super::{
    Options, Workshop, admin_cookie, authorize, common, create_invite, fetch, finish, join, link,
    location, passkey_support, people, session_of, workshop_with,
};
use passkey_support::{Authenticator, Browser, setup_code, who};
use reqwest::StatusCode;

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
