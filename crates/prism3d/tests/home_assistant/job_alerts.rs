//! Prove release registration from a loopback printer through Host to a
//! loopback notification destination. Both owners use their private APIs.

use super::*;

async fn select_destination(http: &Client, base: &str) {
    let settings = format!("{base}/api/settings/notifications");
    let source = read_json(http, &settings).await;
    let result = http
        .put(&settings)
        .json(&json!({
            "action":"add", "name":"Bench alerts", "enabled":true,
            "target":{"provider":"home_assistant", "source_revision":source["source_revision"]}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::NO_CONTENT);
    let configured = read_json(http, &settings).await;
    let selected = &configured["destinations"][0];
    let alerts = format!("{base}/api/printers/job-alerts");
    let mut policy = read_json(http, &alerts).await;
    policy.as_object_mut().unwrap().remove("photo_destinations");
    policy["destinations"] = json!([{"id":selected["id"], "revision":selected["revision"]}]);
    policy["started"] = json!("S/{printer}");
    let reply = http.put(&alerts).json(&policy).send().await.unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
}

async fn running_printer() -> String {
    let printer = Router::new()
        .route("/server/info", get(|| async {
            axum::Json(json!({"result":{"klippy_state":"ready","components":[]}}))
        }))
        .route("/printer/objects/query", get(|| async {
            axum::Json(json!({"result":{"status":{
                "print_stats":{"state":"printing","filename":"private.gcode","print_duration":15.0},
                "virtual_sdcard":{"progress":0.1}
            }}}))
        }));
    common::serve_fake(printer).await
}

#[tokio::test]
async fn the_binary_delivers_an_observed_start_through_the_configured_host_destination() {
    let db = common::database().await;
    let remote = start_home_assistant().await;
    let mut server = command(&db.host_url, &db.machines).spawn().unwrap();
    let mut output = BufReader::new(server.stdout.take().unwrap());
    let address = ready_address(&mut output, &mut String::new()).await;
    let base = format!("http://{address}");
    let cookie = join_binary_as_admin(&base, &db.host_store()).await;
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("cookie", cookie.parse().unwrap());
    let http = Client::builder()
        .no_proxy()
        .default_headers(headers)
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    save_connection(&http, &format!("{base}{SETTINGS}"), &remote.url, TOKEN).await;
    select_destination(&http, &base).await;
    let (received, resume) = remote.service_pause.arm();
    let reply = http
        .post(format!("{base}/api/printers"))
        .json(&json!({
            "address":running_printer().await, "name":"Bench", "model":"snapmaker-u1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), StatusCode::CREATED);
    timeout(Duration::from_secs(10), received)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        *remote.services.lock().unwrap(),
        [json!({
            "type":"call_service", "domain":"persistent_notification", "service":"create",
            "id":1, "service_data":{"message":"S/Bench"}
        })]
    );
    resume.send(()).unwrap();
    stop(&mut server).await;
}
