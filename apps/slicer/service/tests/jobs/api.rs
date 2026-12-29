use super::*;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request as HttpRequest, StatusCode, header},
};
use serde_json::{Value, json};
use tower::ServiceExt;

fn api(f: &Fixture) -> Router {
    slicer_service::routes(f.jobs.clone()).layer(Extension(f.user.clone()))
}

async fn call(router: Router, path: &str, data: Value, status: StatusCode) -> Value {
    let request = HttpRequest::post(format!("/api/slicer/{path}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(data.to_string()))
        .unwrap();
    let response = router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), status);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn multipart(plan: &str, fields: &[&str]) -> HttpRequest<Body> {
    let mut content =
        format!("--plate\r\nContent-Disposition: form-data; name=\"plan\"\r\n\r\n{plan}\r\n");
    for field in fields {
        content.push_str(&format!("--plate\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"plate.stl\"\r\n\r\n\u{4}\r\n"));
    }
    content.push_str("--plate--\r\n");
    HttpRequest::post("/api/slicer/jobs")
        .header("x-prism3d-upload", "1")
        .header(header::CONTENT_TYPE, "multipart/form-data; boundary=plate")
        .body(Body::from(content))
        .unwrap()
}

async fn json_response(router: Router, request: HttpRequest<Body>, expected: StatusCode) -> Value {
    let response = router.oneshot(request).await.unwrap();
    let status = response.status();
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status, expected, "{value}");
    value
}

fn poll(job: JobId) -> HttpRequest<Body> {
    HttpRequest::get(format!("/api/slicer/jobs/{}", job.0))
        .body(Body::empty())
        .unwrap()
}

#[tokio::test]
async fn an_exact_job_poll_recovers_the_submit_receipt_and_reports_progress() {
    let mut f = Fixture::new(false).await;
    let plan = json!({"request":request(),"plates":[{"id":FIRST,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])}]});
    let upload = multipart(&plan.to_string(), &[&FIRST.0.to_string()]);
    let receipt = json_response(api(&f), upload, StatusCode::OK).await;
    let recovered = json_response(api(&f), poll(JOB), StatusCode::OK).await;
    assert_eq!(recovered, receipt);
    assert_eq!(recovered["phase"], "waiting");
    assert_eq!(recovered["request"]["id"], json!(JOB));

    assert!(f.worker.step().await.unwrap());
    let settled = json_response(api(&f), poll(JOB), StatusCode::OK).await;
    assert_eq!(settled["phase"], "sliced");
    assert_eq!(settled["attempt"], receipt["attempt"]);
    assert_eq!(settled["plates"][0]["state"]["sliced"]["size"], 2);
}

#[tokio::test]
async fn an_exact_job_poll_requires_current_access_and_hides_other_owners_jobs() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST]).await;
    let bare = slicer_service::routes(f.jobs.clone());
    assert_eq!(
        json_response(bare.clone(), poll(JOB), StatusCode::UNAUTHORIZED).await["code"],
        "sign_in"
    );
    let admin = bare.layer(Extension(f.admin.clone()));
    let absent = json_response(api(&f), poll(JobId(id(42))), StatusCode::NOT_FOUND).await;
    assert_eq!(absent, json!({"code":"not_found"}));
    assert_eq!(
        json_response(admin, poll(JOB), StatusCode::NOT_FOUND).await,
        absent
    );

    f.host.version.store(0, SeqCst);
    assert_eq!(
        json_response(api(&f), poll(JOB), StatusCode::FORBIDDEN).await["code"],
        "forbidden"
    );
    f.host.version.store(1, SeqCst);
    f.host.source_visible.store(false, SeqCst);
    assert_eq!(
        json_response(api(&f), poll(JOB), StatusCode::NOT_FOUND).await,
        absent
    );
    f.host.source_visible.store(true, SeqCst);
    assert!(f.worker.step().await.unwrap());
    assert_eq!(
        json_response(api(&f), poll(JOB), StatusCode::OK).await["phase"],
        "sliced"
    );
    f.host.clock.fetch_add(86400, SeqCst);
    assert_eq!(
        json_response(api(&f), poll(JOB), StatusCode::NOT_FOUND).await,
        absent
    );
}

#[tokio::test]
async fn curated_profiles_are_offered_only_while_the_exact_selection_is_available() {
    let f = Fixture::new(false).await;
    let get = || {
        HttpRequest::get("/api/slicer/profiles")
            .body(Body::empty())
            .unwrap()
    };
    f.tool.version.store(2, SeqCst);
    assert_eq!(
        json_response(api(&f), get(), StatusCode::OK).await,
        json!([])
    );
    f.tool.version.store(1, SeqCst);
    assert_eq!(
        json_response(api(&f), get(), StatusCode::OK).await,
        json!([{
            "server":"prusa_slicer", "version":"1", "preview":null,
            "target":{"maker":"prusa","model":"Core","nozzle_microns":400},
            "settings":{"slicer":"prusa_slicer","profiles":{
                "printer":"Core","process":"Fine","filaments":["PLA"],"overrides":{}
            }}
        }])
    );
}

#[tokio::test]
async fn a_submitter_cannot_choose_a_preview_projection() {
    let f = Fixture::new(false).await;
    let mut request = json!(request());
    request["preview"] = json!("orca_u1_deposition");
    let plan = json!({"request":request,"plates":[{"id":FIRST,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])}]});
    let upload = multipart(&plan.to_string(), &[&FIRST.0.to_string()]);
    assert_eq!(
        json_response(api(&f), upload, StatusCode::UNPROCESSABLE_ENTITY).await,
        json!({"code":"invalid"})
    );
}

#[tokio::test]
async fn a_large_file_reopens_with_digests_instead_of_resending_each_plates_profile() {
    let mut f = Fixture::new(false).await;
    let mut plates = Vec::new();
    let ids: Vec<_> = (100..116).map(|n| id(n).to_string()).collect();
    for plate in &ids {
        let mut values = profiles();
        for n in 0..500 {
            values
                .overrides
                .insert(format!("print_setting_{n}"), plate.clone());
        }
        values
            .overrides
            .insert("nullable_value".into(), String::new());
        plates.push(json!({"id":plate,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4]),"settings":Settings::PrusaSlicer(values)}));
    }
    let plan = json!({"request":request(),"plates":plates}).to_string();
    assert!(plan.len() > 400_000);
    let fields: Vec<_> = ids.iter().map(String::as_str).collect();
    let receipt = json_response(api(&f), multipart(&plan, &fields), StatusCode::OK).await;
    assert_eq!(
        receipt["plates"][0]["settings"]["profiles"]["overrides"]["nullable_value"],
        ""
    );
    assert!(f.worker.step().await.unwrap());
    assert!(f.worker.step().await.unwrap());
    let mut open: Vec<_> = (100..200)
        .map(|n| {
            json!({
                "id":id(n),
                "checksum":receipt["plates"][0]["checksum"],
                "settings_digest":receipt["plates"][0]["settings_digest"]
            })
        })
        .collect();
    let lookup = |plates: &[Value]| json!({"source":FILE,"printer":request().printer,"server":"prusa_slicer","plates":plates});
    // The second plate has different settings, despite identical STL bytes.
    let stale = call(api(&f), "jobs/file", lookup(&open), StatusCode::OK).await;
    assert_eq!(stale[0]["current"], json!([id(100)]));
    open[1]["settings_digest"] = receipt["plates"][1]["settings_digest"].clone();
    let matched = call(api(&f), "jobs/file", lookup(&open), StatusCode::OK).await;
    assert_eq!(matched[0]["current"], json!([id(100), id(101)]));
}

#[tokio::test]
async fn exhausted_storage_is_not_reported_as_an_oversized_upload() {
    let f = Fixture::new(true).await;
    f.submit(&[FIRST]).await;
    let Db::Postgres(pg, _) = &f.db else {
        unreachable!()
    };
    // Simulate an existing full reservation without allocating GiB in a test.
    sqlx::query("UPDATE slice_jobs SET retained = 4294967296")
        .execute(&pg.pool)
        .await
        .unwrap();
    let next = Request {
        id: JobId(id(31)),
        ..request()
    };
    let plan = json!({"request":next,"plates":[{"id":SECOND,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])}]});
    let data = multipart(&plan.to_string(), &[&SECOND.0.to_string()]);
    let result = json_response(api(&f), data, StatusCode::INSUFFICIENT_STORAGE).await;
    assert_eq!(result["code"], "no_space");
    assert_eq!(f.db.plate_count().await, 1);
}

#[tokio::test]
async fn preview_before_upload_and_reopen_to_download_the_exact_result() {
    let mut f = Fixture::new(false).await;
    let preview = call(api(&f), "availability", json!(request()), StatusCode::OK).await;
    assert_eq!(preview["retention_seconds"], 86400);
    assert_eq!(preview["availability"]["available"]["version"], "0");
    let plan = json!({"request":request(),"plates":[{"id":FIRST,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])}]});
    let data = multipart(&plan.to_string(), &[&FIRST.0.to_string()]);
    let queued = json_response(api(&f), data, StatusCode::OK).await;
    assert_eq!(queued["phase"], "waiting");
    assert_eq!(queued["request"]["id"], json!(JOB));
    assert!(f.worker.step().await.unwrap());
    let lookup = json!({"source":FILE,"printer":request().printer,"server":"prusa_slicer",
        "plates":[{"id":FIRST,"checksum":queued["plates"][0]["checksum"],"settings_digest":queued["plates"][0]["settings_digest"]}]});
    let list = call(api(&f), "jobs/file", lookup, StatusCode::OK).await;
    assert_eq!(list[0]["current"], json!([FIRST]));
    assert_eq!(
        list[0]["plates"][0]["state"]["sliced"]["summary"]["estimates"]["filaments"][0]["support_milligrams"],
        260
    );
    assert_eq!(list[0]["phase"], "sliced");
    assert_eq!(list[0]["plates"][0]["restarted"], false);
    assert_eq!(
        list[0]["plates"][0]["state"]["sliced"]["summary"]["format"],
        "sliced_three_mf"
    );
    let path = format!("jobs/{}/{}", JOB.0, FIRST.0);
    let download = HttpRequest::get(format!("/api/slicer/{path}/download"))
        .body(Body::empty())
        .unwrap();
    let response = api(&f).oneshot(download).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "attachment"
    );
    assert_eq!(
        to_bytes(response.into_body(), 16).await.unwrap().to_vec(),
        vec![4, 42]
    );
    assert_eq!(
        call(
            api(&f),
            &format!("{path}/save"),
            json!(save_intent()),
            StatusCode::OK
        )
        .await,
        json!(id(9))
    );
}

#[tokio::test]
async fn shared_preferences_require_administration_and_a_per_run_override_is_not_saved() {
    let f = Fixture::new(false).await;
    let printer = request().printer;
    let preference = || {
        HttpRequest::put("/api/slicer/preferred")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"printer":printer,"server":"orca_slicer"}).to_string(),
            ))
            .unwrap()
    };
    let denied = json_response(api(&f), preference(), StatusCode::FORBIDDEN).await;
    assert_eq!(denied["code"], "forbidden");
    let admin = slicer_service::routes(f.jobs.clone()).layer(Extension(f.admin.clone()));
    assert_eq!(
        json_response(admin, preference(), StatusCode::OK).await,
        "orca_slicer"
    );
    let actual = call(api(&f), "preferred", json!(printer), StatusCode::OK).await;
    assert_eq!(actual, "orca_slicer");
    let mismatched = call(
        api(&f),
        "availability",
        json!(request()),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(mismatched["code"], "invalid");
    let other = Request {
        settings: Settings::OrcaSlicer(profiles()),
        ..request()
    };
    let plan = json!({"request":other,"plates":[{"id":FIRST,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])}]});
    let data = multipart(&plan.to_string(), &[&FIRST.0.to_string()]);
    let refused = json_response(api(&f), data, StatusCode::UNPROCESSABLE_ENTITY).await;
    assert_eq!(
        refused,
        json!({"code":"unavailable","reason":"not_installed"})
    );
}

#[tokio::test]
async fn commands_are_attempt_scoped_and_a_spoofed_header_is_not_a_caller() {
    let mut f = Fixture::new(false).await;
    let job = f.submit(&[FIRST]).await;
    let path = format!("jobs/{}", JOB.0);
    let cancel = json!({"attempt":job.attempt,"change":"cancel"});
    let fake = HttpRequest::post(format!("/api/slicer/{path}"))
        .header("X-Prism3D-Profile", USER.0.to_string())
        .header("X-Prism3D-Role", "admin")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(cancel.to_string()))
        .unwrap();
    let result = json_response(
        slicer_service::routes(f.jobs.clone()),
        fake,
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(result["code"], "sign_in");
    let result = call(api(&f), &path, cancel.clone(), StatusCode::OK).await;
    assert_eq!(result["phase"], "cancelled");
    assert!(!f.worker.step().await.unwrap());
    let retry = json!({"attempt":job.attempt,"change":"retry"});
    let result = call(api(&f), &path, retry, StatusCode::OK).await;
    assert_eq!(result["phase"], "waiting");
    assert_eq!(
        call(api(&f), &path, cancel, StatusCode::CONFLICT).await["code"],
        "stale_attempt"
    );
    let save = format!("{path}/{}/save", FIRST.0);
    assert_eq!(
        call(api(&f), &save, json!(save_intent()), StatusCode::NOT_FOUND).await["code"],
        "not_found"
    );
    let connected = Request {
        printer: Printer {
            connected: Some(PrinterId(id(73))),
            ..request().printer
        },
        ..request()
    };
    assert_eq!(
        call(
            api(&f),
            "availability",
            json!(connected),
            StatusCode::SERVICE_UNAVAILABLE
        )
        .await["code"],
        "dependency"
    );
}

#[tokio::test]
async fn upload_stalls_are_not_size_errors_and_real_progress_resets_the_clock() {
    use futures_util::stream;
    use std::time::Duration;
    let f = Fixture::new(false).await;
    tokio::time::pause();
    // Supply the multipart header slowly and deliberately omit its last
    // field. It must reach the parser, despite taking longer than two minutes.
    let make = |delay: Duration, count: usize| {
        use futures_util::StreamExt;
        let chunks = stream::iter(0..count).then(move |_| async move {
            tokio::time::sleep(delay).await;
            Ok::<_, std::io::Error>("x")
        });
        multipart("{}", &[]).map(|_| Body::from_stream(chunks))
    };
    let slow = json_response(
        api(&f),
        make(Duration::from_secs(45), 4),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    assert_eq!(slow["code"], "invalid");
    for request in [
        make(Duration::from_secs(65), 1),
        make(Duration::from_secs(45), 90),
    ] {
        let result = json_response(api(&f), request, StatusCode::REQUEST_TIMEOUT).await;
        assert_eq!(result["code"], "upload_timeout");
    }
}

#[tokio::test]
async fn malformed_and_ambiguous_plate_lists_leave_no_partial_job() {
    let f = Fixture::new(false).await;
    let plate = json!({"id":FIRST,"encoding":"stl","input_bytes":1,"checksum":checksum(&[4])});
    let plan = json!({"request":request(),"plates":[plate]}).to_string();
    let key = FIRST.0.to_string();
    let mut form = multipart(&plan, &[&key]);
    form.headers_mut().remove("x-prism3d-upload");
    assert_eq!(
        json_response(api(&f), form, StatusCode::FORBIDDEN).await["code"],
        "forbidden"
    );
    let large = multipart(&"x".repeat(3 * 1024 * 1024), &[]);
    assert_eq!(
        json_response(api(&f), large, StatusCode::PAYLOAD_TOO_LARGE).await["code"],
        "limit"
    );
    for data in [
        multipart(&plan, &[]),
        multipart(&plan, &["different"]),
        multipart(&plan, &[&key, &key]),
        multipart("{}", &[]),
        multipart(&json!({"request":request(),"plates":[]}).to_string(), &[]),
        multipart(
            &json!({"request":request(),"plates":[plate,plate]}).to_string(),
            &[&key, &key],
        ),
    ] {
        let result = json_response(api(&f), data, StatusCode::UNPROCESSABLE_ENTITY).await;
        assert_eq!(result["code"], "invalid");
    }
    let oversized = json!({"request":request(),"plates":vec![plate;17]});
    let result = json_response(
        api(&f),
        multipart(&oversized.to_string(), &[]),
        StatusCode::PAYLOAD_TOO_LARGE,
    )
    .await;
    assert_eq!(result["code"], "limit");
    assert!(f.jobs.for_file(&f.user, FILE).await.unwrap().is_empty());
}
