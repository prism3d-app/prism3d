//! Standalone Filament's provider-first setup and returning provider sign-in.

use prism3d_identity::cookie_headers::{
    CEREMONY_COOKIE, LOGIN_COOKIE, SESSION_COOKIE, SETUP_COOKIE,
};
use reqwest::{Client, Response, Url, header};
use serde_json::{Value, json};
use test_support::Authenticator;
use uuid::Uuid;

fn cookie<'a>(response: &'a Response, name: &str) -> Option<(&'a str, &'a str)> {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|set| {
            let (pair, attributes) = set.to_str().unwrap().split_once(';').unwrap();
            let (key, value) = pair.split_once('=').unwrap();
            (key == name).then_some((value, attributes))
        })
}

fn issued(response: &Response, name: &str) -> String {
    let (value, attributes) = cookie(response, name).unwrap_or_else(|| panic!("missing {name}"));
    assert!(!value.is_empty(), "{name}");
    assert!(
        attributes
            .split(';')
            .any(|attr| attr.trim().eq_ignore_ascii_case("HttpOnly"))
    );
    format!("{name}={value}")
}

async fn callback(client: &Client, base: &str, start: Response) -> Response {
    assert_eq!(start.status(), 303);
    let destination = Url::parse(start.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    let (_, state) = destination
        .query_pairs()
        .find(|(key, _)| key == "state")
        .unwrap();
    let login = issued(&start, LOGIN_COOKIE);
    let redeem = || {
        client
            .get(format!("{base}/login/callback"))
            .query(&[("code", "mock"), ("state", state.as_ref())])
            .header(header::COOKIE, &login)
            .send()
    };
    let done = redeem().await.unwrap();
    assert_eq!(done.status(), 303);
    assert!(
        !redeem()
            .await
            .unwrap()
            .headers()
            .contains_key(header::SET_COOKIE)
    );
    done
}

/// Enroll the first Admin and return the session issued for the new passkey.
pub async fn join(client: &Client, base: &str, code: &str) -> String {
    let choices: Value = client
        .get(format!("{base}/api/sign-in"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(choices["setup"], true);
    assert_eq!(choices["passkeys"], true);
    assert_eq!(choices["providers"][0]["name"], "Local");
    // The loopback listener may differ from the workshop address used by the browser.
    let origin = choices["address"].as_str().unwrap();
    let start = client
        .post(format!("{base}/login/join"))
        .header(header::ORIGIN, origin)
        .form(&[
            ("code", code),
            ("name", "Ada"),
            ("provider", choices["providers"][0]["id"].as_str().unwrap()),
            ("next", "/filament/places"),
        ])
        .send()
        .await
        .unwrap();
    let pending = callback(client, base, start).await;
    assert!(cookie(&pending, SESSION_COOKIE).is_none());
    let location = pending.headers()[header::LOCATION].to_str().unwrap();
    let redirect = pending.url().join(location).unwrap();
    let (_, setup) = redirect
        .query_pairs()
        .find(|(key, _)| key == "setup")
        .unwrap();
    let setup = Uuid::parse_str(&setup).unwrap();
    assert_eq!(
        location,
        format!("/login?setup={setup}&next=%2Ffilament%2Fplaces")
    );
    let binding = issued(&pending, SETUP_COOKIE);
    let options = client
        .post(format!("{base}/login/passkey/setup/options"))
        .header(header::ORIGIN, origin)
        .header(header::COOKIE, &binding)
        .json(&json!({ "setup": setup }))
        .send()
        .await
        .unwrap();
    assert_eq!(options.status(), 200);
    assert!(cookie(&options, SESSION_COOKIE).is_none());
    let ceremony = issued(&options, CEREMONY_COOKIE);
    let credential = Authenticator::new(origin).create(&options.json().await.unwrap());
    let done = client
        .post(format!("{base}/login/passkey/setup"))
        .header(header::ORIGIN, origin)
        .header(header::COOKIE, format!("{binding}; {ceremony}"))
        .json(&json!({ "credential": credential }))
        .send()
        .await
        .unwrap();
    assert_eq!(done.status(), 204);
    for name in [SETUP_COOKIE, CEREMONY_COOKIE] {
        let (value, attributes) = cookie(&done, name).unwrap();
        assert!(value.is_empty(), "{name}");
        assert!(attributes.split(';').any(|attr| attr.trim() == "Max-Age=0"));
    }
    issued(&done, SESSION_COOKIE)
}

/// Sign in from another browser using the provider linked during setup.
pub(super) async fn sign_in(client: &Client, base: &str, provider: Uuid) -> String {
    let start = client
        .get(format!("{base}/login/start"))
        .query(&[
            ("provider", provider.to_string()),
            ("next", "/filament/places".into()),
        ])
        .send()
        .await
        .unwrap();
    let done = callback(client, base, start).await;
    assert_eq!(done.headers()[header::LOCATION], "/filament/places");
    issued(&done, SESSION_COOKIE)
}
