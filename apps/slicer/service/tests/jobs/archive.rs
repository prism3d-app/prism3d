use super::*;
use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request as HttpRequest, StatusCode, header},
    response::Response,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::io::{Cursor, Read};
use tower::ServiceExt;
use zip::ZipArchive;

const ARCHIVE: &str = "/api/slicer/results/download";
const NEXT: JobId = JobId(id(70));
const FIRST_TWO: [(u32, JobId, PlateId); 2] = [(1, JOB, FIRST), (2, JOB, SECOND)];

fn route(f: &Fixture, caller: Option<&Arc<Caller>>) -> Router {
    let router = slicer_service::routes(f.jobs.clone());
    if let Some(caller) = caller {
        router.layer(Extension(caller.clone()))
    } else {
        router
    }
}

fn get(items: &[(u32, JobId, PlateId)]) -> HttpRequest<Body> {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    for &(number, job, plate) in items {
        query.append_pair("item", &format!("{number}:{}:{}", job.0, plate.0));
    }
    query_request(&query.finish())
}

fn query_request(query: &str) -> HttpRequest<Body> {
    HttpRequest::get(format!("{ARCHIVE}?{query}"))
        .body(Body::empty())
        .unwrap()
}

async fn refused(response: Response, status: StatusCode, code: &str) {
    assert_eq!(response.status(), status);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert!(!response.headers().contains_key(header::CONTENT_DISPOSITION));
    let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!({"code":code})
    );
}

async fn complete(f: &mut Fixture, count: usize) {
    for _ in 0..count {
        assert!(f.worker.step().await.unwrap());
    }
}

async fn submit_next(f: &Fixture, caller: &Caller, source: Source) {
    f.jobs
        .submit(
            caller,
            Request {
                id: NEXT,
                source,
                ..request()
            },
            uploads(&[THIRD]),
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn browser_get_archives_exact_bytes_in_plate_order_across_jobs() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        f.tool.mode.store(10, SeqCst);
        // A binary result needs several archive blocks, including a short tail.
        let binary = vec![0xfe; 130_123];
        let mut inputs = uploads(&[FIRST, SECOND]);
        inputs[1].input_bytes = u64::try_from(binary.len()).unwrap();
        inputs[1].checksum = checksum(&binary);
        inputs[1].stream = Box::new(SourceBytes(Cursor::new(binary.clone())));
        f.jobs.submit(&f.user, request(), inputs).await.unwrap();
        submit_next(&f, &f.user, FILE).await;
        complete(&mut f, 3).await;
        let response = route(&f, Some(&f.user))
            .oneshot(get(&[(7, NEXT, THIRD), FIRST_TWO[1], FIRST_TWO[0]]))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers();
        assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(headers[header::CONTENT_TYPE], "application/zip");
        assert_eq!(
            headers[header::CONTENT_DISPOSITION],
            "attachment; filename=\"sliced-plates.zip\""
        );
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        let bytes = to_bytes(response.into_body(), 140_000).await.unwrap();
        let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(zip.len(), 3);
        let mut binary_result = binary;
        binary_result.push(42);
        for (index, (name, expected)) in [
            ("Plate-1.gcode", vec![4, 42]),
            ("Plate-2.bgcode", binary_result),
            ("Plate-7.3mf", vec![6, 42]),
        ]
        .into_iter()
        .enumerate()
        {
            let mut entry = zip.by_index(index).unwrap();
            assert_eq!(entry.name().unwrap(), name);
            let mut actual = Vec::new();
            entry.read_to_end(&mut actual).unwrap();
            assert_eq!(actual, expected);
        }
    }
}

#[tokio::test]
async fn archive_requires_the_current_submitter_of_every_result() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    submit_next(&f, &f.admin, FILE).await;
    complete(&mut f, 3).await;
    let private = || get(&FIRST_TWO);
    refused(
        route(&f, None).oneshot(private()).await.unwrap(),
        StatusCode::UNAUTHORIZED,
        "sign_in",
    )
    .await;
    refused(
        route(&f, Some(&f.user))
            .oneshot(get(&[FIRST_TWO[0], (2, NEXT, THIRD)]))
            .await
            .unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
    f.host.source_visible.store(false, SeqCst);
    refused(
        route(&f, Some(&f.user)).oneshot(private()).await.unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
}

#[tokio::test]
async fn archive_cannot_mix_revisions_of_the_same_logical_file() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST]).await;
    let Source::Library { project, file, .. } = FILE else {
        unreachable!()
    };
    submit_next(
        &f,
        &f.user,
        Source::Library {
            project,
            file,
            revision: RevisionId(id(81)),
        },
    )
    .await;
    complete(&mut f, 2).await;
    refused(
        route(&f, Some(&f.user))
            .oneshot(get(&[FIRST_TWO[0], (2, NEXT, THIRD)]))
            .await
            .unwrap(),
        StatusCode::UNPROCESSABLE_ENTITY,
        "invalid",
    )
    .await;
}

#[tokio::test]
async fn a_missing_or_unfinished_second_result_never_starts_an_archive() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    complete(&mut f, 1).await;
    for items in [
        FIRST_TWO,
        [FIRST_TWO[0], (2, JOB, THIRD)],
        [FIRST_TWO[0], (2, NEXT, THIRD)],
    ] {
        refused(
            route(&f, Some(&f.user)).oneshot(get(&items)).await.unwrap(),
            StatusCode::NOT_FOUND,
            "not_found",
        )
        .await;
    }
    complete(&mut f, 1).await;
    let response = route(&f, Some(&f.user))
        .oneshot(get(&FIRST_TWO))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    f.host.clock.store(86500, SeqCst);
    refused(
        route(&f, Some(&f.user))
            .oneshot(get(&FIRST_TWO))
            .await
            .unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
}

#[tokio::test]
async fn a_corrupt_second_result_is_refused_before_attachment_headers() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    complete(&mut f, 2).await;
    let path = result_path(&f, SECOND).await;
    // Changing bytes without changing file length must fail verification too.
    tokio::fs::write(&path, [5, 0]).await.unwrap();
    let api = route(&f, Some(&f.user));
    refused(
        api.clone().oneshot(get(&FIRST_TWO)).await.unwrap(),
        StatusCode::INTERNAL_SERVER_ERROR,
        "store",
    )
    .await;
    tokio::fs::remove_file(path).await.unwrap();
    refused(
        api.oneshot(get(&FIRST_TWO)).await.unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
}

#[tokio::test]
async fn loss_of_a_verified_file_during_streaming_aborts_the_archive() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    complete(&mut f, 2).await;
    let path = result_path(&f, SECOND).await;
    let response = route(&f, Some(&f.user))
        .oneshot(get(&FIRST_TWO))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    let header = body.next().await.unwrap().unwrap();
    assert!(!header.is_empty());
    // Simulate an out-of-band disk fault, rather than owner retention (which
    // respects the read lease). This occurs after preflight and the first frame.
    tokio::fs::write(path, []).await.unwrap();
    let mut partial = header.to_vec();
    while let Ok(chunk) = body
        .next()
        .await
        .expect("failed read must not be clean EOF")
    {
        partial.extend_from_slice(&chunk);
    }
    assert!(matches!(
        ZipArchive::new(Cursor::new(partial)),
        Err(zip::result::ZipError::InvalidArchive(_))
    ));
}

#[tokio::test]
async fn malformed_and_duplicate_entries_are_refused_before_looking_up_results() {
    let f = Fixture::new(false).await;
    let api = route(&f, Some(&f.user));
    for request in [
        get(&[]),
        get(&FIRST_TWO[..1]),
        get(&[FIRST_TWO[0], (0, JOB, SECOND)]),
        get(&[FIRST_TWO[0], (1, JOB, SECOND)]),
        get(&[FIRST_TWO[0], (2, JOB, FIRST)]),
        query_request(&format!("item=1:{}:{}&item=2:bad:uuid", JOB.0, FIRST.0)),
    ] {
        refused(
            api.clone().oneshot(request).await.unwrap(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid",
        )
        .await;
    }
}

#[tokio::test]
async fn oversize_queries_are_refused_without_starting_an_archive() {
    let f = Fixture::new(false).await;
    let api = route(&f, Some(&f.user));
    let seventeen: Vec<_> = (1..=17)
        .map(|n| (n, JOB, PlateId(id(u128::from(n)))))
        .collect();
    for request in [get(&seventeen), query_request(&"x".repeat(4097))] {
        refused(
            api.clone().oneshot(request).await.unwrap(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "limit",
        )
        .await;
    }
}

async fn result_path(f: &Fixture, plate: PlateId) -> std::path::PathBuf {
    let result = f.jobs.download(&f.user, JOB, plate).await.unwrap();
    result.stream.path().to_owned()
}

#[tokio::test]
async fn dropping_an_archive_frees_a_slot_for_another_download() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    complete(&mut f, 2).await;
    let api = route(&f, Some(&f.user));
    let mut active = Vec::new();
    for _ in 0..4 {
        let response = api.clone().oneshot(get(&FIRST_TWO)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        active.push(response);
    }
    refused(
        api.clone().oneshot(get(&FIRST_TWO)).await.unwrap(),
        StatusCode::TOO_MANY_REQUESTS,
        "busy",
    )
    .await;
    drop(active.pop());
    let response = api.oneshot(get(&FIRST_TWO)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn dropping_an_in_progress_archive_releases_its_leases() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    complete(&mut f, 2).await;
    let first = result_path(&f, FIRST).await;
    let second = result_path(&f, SECOND).await;
    let response = route(&f, Some(&f.user))
        .oneshot(get(&FIRST_TWO))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body().into_data_stream();
    assert!(!body.next().await.unwrap().unwrap().is_empty());
    f.host.clock.store(86500, SeqCst);
    assert!(!f.worker.step().await.unwrap());
    assert!(first.exists() && second.exists());
    drop(body);
    assert!(!f.worker.step().await.unwrap());
    assert!(!first.exists() && !second.exists());
}
