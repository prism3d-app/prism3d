use super::*;
use crate::cookie::LOGIN_SECONDS;
use crate::sign_in::passkeys::registration_options;
use crate::{Product, Secrets, read_providers};
use axum::http::header;
use test_support::{Authenticator, HostDatabase};

#[tokio::test]
async fn confirmation_expiring_after_verification_rolls_back_the_whole_registration() {
    let database = HostDatabase::start().await;
    let providers = read_providers(
        "[providers.test]\npreset='github'\nclient_id='fixture'\nclient_secret_env='FIXTURE'",
        &Secrets {
            env: &|_| Some("fixture".into()),
            file: &|_| unreachable!(),
        },
    )
    .unwrap();
    let state = AppState {
        product: Product::Prism3D,
        pool: database.pool.clone(),
        grant_fences: Default::default(),
        session_key: [9; 32].into(),
        public_url: "https://workshop.invalid".into(),
        providers: providers.into(),
        hosted_approvals: None,
        http: reqwest::Client::new(),
        login_index: None,
        web_index: None,
    };
    let code = profiles::setup_code(&state.pool).await.unwrap().unwrap();
    let join = Join {
        code: profiles::good_code(&state.pool, &code)
            .await
            .unwrap()
            .unwrap(),
        name: "Ada".into(),
        setup: true,
    };
    let response = confirmed(&state, &join, &state.providers[0], "ada".into(), "/")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::ORIGIN, state.public_url.parse().unwrap());
    let cookie = response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split_once(';')
        .unwrap()
        .0;
    headers.insert(header::COOKIE, cookie.parse().unwrap());
    let mut verified = proof(&state, &headers).unwrap();
    let party = available(&state).unwrap();
    let profile = verified.pending.profile;
    let (options, registration) = registration_options(&party, profile, "Ada", None).unwrap();
    let credential = Authenticator::new(&state.public_url).create(&options);
    let passkey = party
        .finish_passkey_registration(&serde_json::from_value(credential).unwrap(), &registration)
        .unwrap();

    // Model a wait of the entire confirmation lifetime without sleeping.
    verified.expires -= LOGIN_SECONDS;
    let made = Made {
        asked: verified,
        passkey,
        label: "Device".into(),
    };
    assert!(save(&state, &headers, made).await.unwrap().is_none());
    assert!(profiles::setup_due(&state.pool).await.unwrap());
    assert!(
        crate::sign_in::credential_ids(&state.pool, profile)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        profiles::good_code(&state.pool, &code).await.unwrap(),
        Some(join.code)
    );
}
