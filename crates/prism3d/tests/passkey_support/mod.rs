//! A browser's cookie jar and workshop requests for the passkey tests (ADR 0004).
#![allow(dead_code)]

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::StatusCode;
use serde_json::Value;
use serde_json::json;
pub use test_support::Authenticator;

use crate::common;
use crate::common::App;
use crate::common::Database;

pub fn decode(value: &Value) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(value.as_str().unwrap()).unwrap()
}

/// A browser: it keeps the cookies the workshop sets, and holds passkeys.
pub struct Browser {
    pub app_url: String,
    pub origin: String,
    pub cookies: Vec<(String, String)>,
}

impl Browser {
    pub fn new(app: &App) -> Self {
        Browser {
            app_url: app.url.clone(),
            origin: app.state.public_url.clone(),
            cookies: Vec::new(),
        }
    }

    pub async fn post(&mut self, path: &str, body: &Value) -> (StatusCode, Value) {
        let response = self.post_capturing_cookies(path, body).await;
        (
            response.status(),
            response.json().await.unwrap_or(Value::Null),
        )
    }

    async fn post_capturing_cookies(&mut self, path: &str, body: &Value) -> reqwest::Response {
        let cookie = self
            .cookies
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ");
        let response = common::client()
            .post(format!("{}{path}", self.app_url))
            .header("origin", &self.origin)
            .header("cookie", cookie)
            .json(body)
            .send()
            .await
            .unwrap();
        for set in response.headers().get_all("set-cookie") {
            let (pair, _) = set.to_str().unwrap().split_once(';').unwrap();
            let (name, value) = pair.split_once('=').unwrap();
            self.cookies.retain(|(kept, _)| kept != name);
            if !value.is_empty() {
                self.cookies.push((name.to_string(), value.to_string()));
            }
        }
        response
    }

    pub fn session(&self) -> Option<String> {
        self.cookies
            .iter()
            .find(|(name, _)| name == "prism3d_session")
            .map(|(name, value)| format!("{name}={value}"))
    }

    /// Enters `code` and `name`, and makes a passkey with `authenticator`.
    pub async fn join(
        &mut self,
        authenticator: &mut Authenticator,
        code: &str,
        name: &str,
    ) -> StatusCode {
        let (status, options) = self
            .post(
                "/login/passkey/join/options",
                &json!({ "code": code, "name": name }),
            )
            .await;
        if status != StatusCode::OK {
            return status;
        }
        let credential = authenticator.create(&options);
        let body = json!({ "credential": credential, "label": "Laptop" });
        self.post("/login/passkey/join", &body).await.0
    }

    /// Enters a device or recovery code, and makes a passkey with `authenticator` for the profile
    /// the code names.
    pub async fn add(&mut self, authenticator: &mut Authenticator, code: &str) -> StatusCode {
        let (status, options) = self
            .post("/login/passkey/add/options", &json!({ "code": code }))
            .await;
        if status != StatusCode::OK {
            return status;
        }
        let credential = authenticator.create(&options);
        let body = json!({ "credential": credential, "label": "Phone" });
        self.post("/login/passkey/add", &body).await.0
    }

    pub async fn sign_in(&mut self, authenticator: &mut Authenticator) -> StatusCode {
        self.return_with(authenticator, &json!({})).await.status()
    }

    pub async fn return_with(
        &mut self,
        authenticator: &mut Authenticator,
        choice: &Value,
    ) -> reqwest::Response {
        let (status, options) = self.post("/login/passkey/options", choice).await;
        assert_eq!(status, StatusCode::OK);
        let credential = authenticator.get(&options);
        self.post_capturing_cookies("/login/passkey", &credential)
            .await
    }
}

pub async fn setup_code(db: &Database) -> String {
    prism3d::setup_code(&db.host_store())
        .await
        .unwrap()
        .unwrap()
}

/// Who the workshop says `session` is, or None when it lets no one in on it.
pub async fn who(app: &App, session: Option<String>) -> Option<String> {
    let response = common::client()
        .get(format!("{}/api/people", app.url))
        .header("cookie", session.unwrap_or_default())
        .send()
        .await
        .unwrap();
    if response.status() != StatusCode::OK {
        return None;
    }
    let people: Value = response.json().await.unwrap();
    let you = people["you"].as_str()?.to_string();
    people["people"]
        .as_array()?
        .iter()
        .find(|person| person["id"] == you.as_str())
        .and_then(|person| person["name"].as_str())
        .map(str::to_string)
}

/// Ada joins with the setup code and a passkey.
pub async fn ada_in(db: &Database) -> (App, Authenticator, String) {
    ada_with(db, false).await
}

pub async fn ada_with(db: &Database, synced: bool) -> (App, Authenticator, String) {
    let app = common::serve(db).await;
    let code = setup_code(db).await;
    let mut browser = Browser::new(&app);
    let mut passkey = Authenticator::new(&browser.origin);
    passkey.synced = synced;
    assert_eq!(
        browser.join(&mut passkey, &code, "Ada").await,
        StatusCode::NO_CONTENT
    );
    let session = browser.session().expect("a session");
    (app, passkey, session)
}

/// A signed-in request to the workshop's API: `method` on `path`, with `body` when there is one.
pub async fn call(
    app: &App,
    session: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = common::client()
        .request(method, format!("{}{path}", app.url))
        .header("cookie", session);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// Ada invites Grace, who joins with a passkey. Grace's session, key and profile id.
pub async fn grace_joins(app: &App, ada: &str) -> (String, Authenticator, String) {
    let (_, invite) = call(app, ada, reqwest::Method::POST, "/api/people/invites", None).await;
    let mut browser = Browser::new(app);
    let mut key = Authenticator::new(&browser.origin);
    let code = invite["code"].as_str().unwrap();
    assert_eq!(
        browser.join(&mut key, code, "Grace").await,
        StatusCode::NO_CONTENT
    );
    let session = browser.session().expect("a session");
    let (_, people) = call(app, &session, reqwest::Method::GET, "/api/people", None).await;
    let id = people["you"].as_str().unwrap().to_string();
    (session, key, id)
}
