//! Disposable browser fixture for the standalone Workspace document.
//! The production standalone identity deployment is owned by #500.

use std::sync::Arc;

use axum::{Router, response::Redirect, routing::get};
use prism3d_host::{
    BundleConfig, admission, help_documents, settings_document, sign_in_routes, web_root,
};
use prism3d_identity::{Product, sign_in::Target};
use tokio::net::TcpListener;
use tower_http::services::ServeFile;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let config = BundleConfig::from_env().expect("disposable host configuration");
    let pool = config
        .database
        .connect()
        .await
        .expect("disposable identity database");
    prism3d_host::migrate(&pool)
        .await
        .expect("migrate the Host database");
    let key = prism3d_host::checked_settings_key(&pool, config.settings_key, false)
        .await
        .expect("check the Workspace settings key")
        .map(Arc::new);
    let setup = config
        .identity
        .prepare(&pool)
        .await
        .expect("initialize the identity store")
        .expect("the fixture uses a fresh identity database");
    eprintln!("Setup code: {setup}");
    let root = web_root();
    let index = ServeFile::new(root.join("index.html"));
    let mut host = config
        .identity
        .into_host(pool, &root, "index.html")
        .expect("serve the disposable host");
    host.product = Product::Workspace;
    host.login_index = Some(
        tokio::fs::read_to_string(root.join("login.html"))
            .await
            .expect("packaged sign-in document")
            .into(),
    );
    let router = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/", get(|| async { Redirect::to("/workspace") }))
        .merge(admission::private_routes(
            host.clone(),
            Router::new().route_service("/_prism3d/release/projects", index),
        ))
        .merge(help_documents(admission::admitted_document(
            host.clone(),
            Target::Profile,
        )))
        .merge(settings_document(host.clone()))
        .merge(prism3d_ai::workspace_routes(
            host.clone(),
            key,
            prism3d_host::Reach::default(),
        ))
        .merge(sign_in_routes(host));
    let listener = TcpListener::bind(config.bind)
        .await
        .expect("fixture listener");
    axum::serve(listener, router).await.expect("fixture server");
}
