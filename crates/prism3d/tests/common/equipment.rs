//! Equipment integration fixtures act as a signed-in Admin by default.
pub use super::*;

/// Serve the same printer sessions and cameras to a second browser.
pub async fn as_user(app: &App) -> App {
    let cookie = session_cookie(app.host_postgres(), test_provider().id).await;
    with_cookie(app, Some(cookie)).await
}

pub async fn with_cookie(app: &App, cookie: Option<String>) -> App {
    let router = super::with_default_cookie(app.router(), cookie);
    let mut viewer = app.clone();
    viewer.url = format!("http://{}", serve_fake(router).await);
    viewer
}

pub async fn serve(db: &Database) -> App {
    serve_with(db, Options::default()).await
}

pub async fn serve_with_database() -> (Database, App) {
    let db = database().await;
    let app = serve(&db).await;
    (db, app)
}

pub async fn serve_with(db: &Database, mut options: Options) -> App {
    let provider = test_provider();
    let cookie = admin_cookie(&db.host_pool, provider.id).await;
    options.providers.push(provider);
    serve_with_cookie(db, options, Some(cookie)).await
}
