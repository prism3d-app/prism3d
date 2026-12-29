//! Standalone private API requests authenticate with a cookie, never proxy identity headers.

use super::Service;
use prism3d_identity::cookie::{SessionKey, Way};
use prism3d_identity::cookie_headers::SESSION_COOKIE;
use reqwest::{Client, header};
use sqlx::PgPool;
use uuid::Uuid;

pub struct Person {
    pub id: Uuid,
    pub passkey: Uuid,
    key: SessionKey,
    host: PgPool,
}

impl Person {
    async fn seed(pool: &PgPool, key: SessionKey, name: &str, role: &str) -> Self {
        let id = Uuid::new_v4();
        sqlx::query("insert into profiles(id,name,workshop_role) values($1,$2,$3)")
            .bind(id)
            .bind(name)
            .bind(role)
            .execute(pool)
            .await
            .expect("local profile");
        Self::device(pool, key, id).await
    }

    async fn device(pool: &PgPool, key: SessionKey, id: Uuid) -> Self {
        let passkey = Uuid::new_v4();
        // A session checks the exact credential ID, not a new WebAuthn assertion.
        sqlx::query(
            "insert into passkeys(id,profile_id,credential_id,credential,label)
             values($1,$2,uuid_send($1),'{}','Device')",
        )
        .bind(passkey)
        .bind(id)
        .execute(pool)
        .await
        .expect("local passkey");
        Self {
            id,
            passkey,
            key,
            host: pool.clone(),
        }
    }

    pub async fn another_device(&self) -> Self {
        Self::device(&self.host, self.key, self.id).await
    }

    pub async fn cookie(&self, version: i64) -> String {
        let value = test_support::browser_cookie(
            &self.host.clone().into(),
            &self.key,
            Way::Passkey(self.passkey),
            self.id,
            version,
        )
        .await;
        format!("{SESSION_COOKIE}={value}")
    }

    pub async fn client(&self, version: i64) -> Client {
        let mut headers = header::HeaderMap::new();
        headers.insert(header::COOKIE, self.cookie(version).await.parse().unwrap());
        Client::builder().default_headers(headers).build().unwrap()
    }
}

/// The usual Admin client on `Service`, plus a second person for grant and session tests.
pub async fn with_user() -> (Service, Person) {
    with_tailscale(filament_service::DEFAULT_TAILSCALE_API).await
}

pub async fn with_tailscale(api: &str) -> (Service, Person) {
    with_settings(api, None).await
}

pub async fn with_settings(
    api: &str,
    settings_key: Option<prism3d_ai::SettingsKey>,
) -> (Service, Person) {
    let (database, host) = tokio::join!(super::OwnerDatabase::fresh(), test_support::postgres());
    let mut settings = super::settings(&database, test_support::catalog().to_path_buf());
    settings.mode = filament_service::Mode::Standalone;
    settings.tailscale_api = api.to_string();
    let mut key = [0; 32];
    getrandom::fill(&mut key).expect("disposable session key");
    let local = filament_service::LocalConfig {
        session_key: key,
        providers: vec![],
        settings_key,
        replace_settings_key: false,
    };
    let server = filament_service::start_standalone(&settings, &host.url, local)
        .await
        .expect("start standalone");
    let admin = Person::seed(&host.pool, key, "Ada", "admin").await;
    let user = Person::seed(&host.pool, key, "Grace", "user").await;
    (
        super::serving(database, host, None, server, admin.client(0).await),
        user,
    )
}
