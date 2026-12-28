//! Opt-in transfer trial with Caddy 2 and the actual mounted Workspace
//! router. The signed-in browser suites cover the real Host subrequest.

use super::*;
use reqwest::{
    Client,
    multipart::{Form, Part},
};
use tokio::{net::TcpListener, process::Command};

const MIB: usize = 1024 * 1024;
const BLOCKS: usize = 257;
const REPOSITORY: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../..");
const PROXIES: [&str; 2] = [
    "deploy/charts/prism3d/Caddyfile",
    "e2e/projects-standalone.Caddyfile",
];

async fn serve(router: Router) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (address, task)
}

async fn admission(headers: axum::http::HeaderMap) -> Response {
    if headers.contains_key("x-prism3d-profile") || headers.contains_key("x-prism3d-role") {
        return StatusCode::FORBIDDEN.into_response();
    }
    if headers
        .get(header::COOKIE)
        .is_none_or(|cookie| cookie != "session=member")
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    (
        [
            ("x-prism3d-profile", USER.to_string()),
            ("x-prism3d-role", "member".into()),
        ],
        (),
    )
        .into_response()
}

#[tokio::test]
#[ignore = "opt-in 257 MiB upload and download through each release Caddyfile; requires Caddy 2"]
async fn both_release_proxies_stream_large_plates_and_private_results() {
    for proxy in PROXIES {
        // Hosted Rust jobs omit deployment files, so read them only in this opt-in trial.
        let config = tokio::fs::read_to_string(format!("{REPOSITORY}/{proxy}"))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(300), trial(&config))
            .await
            .unwrap();
    }
}

async fn trial(config: &str) {
    let (engine, engines) = tool();
    let f = fixture(Selection::Sqlite("slicer.sqlite3".into()), engines).await;
    wait_for(&f.api, "installed").await;
    let (projects, owner) = serve(f.api.clone()).await;
    let (host, identity) =
        serve(Router::new().route("/api/session/profile", axum::routing::get(admission))).await;
    let listen = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listen.local_addr().unwrap();
    // Only replace listener and upstream addresses. Preserve each proxy's
    // actual matchers, forwarding, body handling and admission rules.
    let config = config
        .replace(
            "\n:8080 {",
            &format!("\nhttp://{address} {{\n        bind 127.0.0.1"),
        )
        .replace("identity-host:8080", &host)
        .replace("projects:8080", &projects);
    let path = f.root.join("Caddyfile");
    tokio::fs::write(&path, config).await.unwrap();
    drop(listen);
    let mut proxy = Command::new("caddy")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", &f.root)
        .env("PRISM3D_UPSTREAM", host)
        .env("PROJECTS_UPSTREAM", projects)
        .arg("run")
        .arg("--config")
        .arg(path)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let base = format!("http://{address}/api/slicer");
    let client = Client::builder().no_proxy().build().unwrap();
    wait_for_proxy(&client, &base).await;
    engine.finish.notify_one();
    let digest = upload(&client, &base).await;
    download(&client, &base, digest).await;
    proxy.kill().await.unwrap();
    owner.abort();
    identity.abort();
}

async fn wait_for_proxy(client: &Client, base: &str) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let failed = client
                .get(base)
                .header("x-prism3d-profile", USER.to_string())
                .header("x-prism3d-role", "admin")
                .send()
                .await;
            if let Ok(reply) = failed {
                assert_eq!(reply.status(), StatusCode::UNAUTHORIZED);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
}

async fn upload(client: &Client, base: &str) -> [u8; 32] {
    let block = axum::body::Bytes::from(vec![42; MIB]);
    let mut hash = Sha256::new();
    for _ in 0..BLOCKS {
        hash.update(&block);
    }
    let checksum: [u8; 32] = hash.finalize().into();
    let size = BLOCKS * MIB;
    let description = json!({"request":plan(json!({"device":Uuid::new_v4()})),"plates":[{"id":FIRST,"encoding":"stl","input_bytes":size,"checksum":checksum}]});
    let stream = futures_util::stream::iter(
        (0..BLOCKS).map(move |_| Ok::<_, std::io::Error>(block.clone())),
    );
    let plate = Part::stream_with_length(reqwest::Body::wrap_stream(stream), size as u64)
        .file_name("plate.stl");
    let form = Form::new()
        .text("plan", description.to_string())
        .part(FIRST.to_string(), plate);
    let reply = client
        .post(format!("{base}/jobs"))
        .header(header::COOKIE, "session=member")
        .header("x-prism3d-upload", "1")
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(
        reply.status(),
        StatusCode::OK,
        "{}",
        reply.text().await.unwrap()
    );
    checksum
}

async fn download(client: &Client, base: &str, digest: [u8; 32]) {
    let url = format!("{base}/jobs/{JOB}/{FIRST}/download");
    let mut reply = loop {
        let reply = client
            .get(&url)
            .header(header::COOKIE, "session=member")
            .send()
            .await
            .unwrap();
        if reply.status() == StatusCode::OK {
            break reply;
        }
        assert_eq!(reply.status(), StatusCode::NOT_FOUND);
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    let mut hash = Sha256::new();
    let mut received = 0;
    while let Some(block) = reply.chunk().await.unwrap() {
        hash.update(&block);
        received += block.len();
    }
    assert_eq!(received, BLOCKS * MIB);
    assert_eq!(<[u8; 32]>::from(hash.finalize()), digest);
}
