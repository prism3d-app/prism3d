use prism3d_host::{HomeAssistantMonitor, HostPool, Reach, settings_routes};
use reqwest::{Method, Response, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::Server;
use crate::support::{PROFILE, config, database, fixture_query, user};

const PATH: &str = "/api/settings/stores";
const FIRST: Uuid = Uuid::from_u128(1);
const SECOND: Uuid = Uuid::from_u128(2);

#[derive(Debug, PartialEq, Eq, Deserialize)]
struct Row {
    id: Uuid,
    name: String,
    homepage: Option<String>,
}

async fn settings(pool: &HostPool, product: prism3d_host::Product) -> Server {
    let local = prism3d_host::prepare_local(
        config(),
        pool.clone(),
        product,
        "http://localhost".into(),
        None,
    )
    .await
    .unwrap();
    let monitor = HomeAssistantMonitor::start_without_filament(pool)
        .await
        .unwrap();
    Server::start(settings_routes(
        &local.identity,
        local.settings_key,
        Reach::default(),
        monitor,
    ))
    .await
    .with_session(pool)
    .await
}

async fn promote(pool: &HostPool) {
    fixture_query!(
        execute,
        pool,
        "update profiles set workshop_role='admin', printer_ids=null"
    )
    .unwrap();
}

fn authorized(server: &Server, method: Method, id: Option<Uuid>) -> reqwest::RequestBuilder {
    let suffix = id.map_or_else(String::new, |id| format!("/{id}"));
    server
        .client
        .request(method, format!("{}{PATH}{suffix}", server.origin))
        .headers(server.session())
        .header("x-prism3d-role", "admin")
}

async fn write(server: &Server, method: Method, id: Option<Uuid>, data: Value) -> Response {
    let request = authorized(server, method.clone(), id);
    let request = if method == Method::DELETE {
        request
    } else {
        request.json(&data)
    };
    request.send().await.unwrap()
}

fn fields(name: &str, homepage: Option<&str>) -> Value {
    json!({ "name": name, "homepage": homepage })
}

async fn create(server: &Server, id: Uuid, fields: Value, separate_from: Option<Uuid>) -> Response {
    write(
        server,
        Method::POST,
        None,
        json!({ "id": id, "fields": fields, "separate_from": separate_from }),
    )
    .await
}

async fn saved(response: Response) {
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"kind": "saved"})
    );
}

async fn list(server: &Server) -> Vec<Row> {
    let response = server.get_as_user(PATH).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "private, no-store"
    );
    response.json().await.unwrap()
}

#[tokio::test]
async fn signed_in_members_read_stores_but_cannot_change_them_by_spoofing_admin_headers() {
    let db = database().await;
    user(&db.pool, &[]).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    assert_eq!(server.get(PATH).await.status(), StatusCode::UNAUTHORIZED);
    promote(&db.pool).await;
    saved(create(&server, FIRST, fields("Print Depot", None), None).await).await;
    fixture_query!(
        execute,
        &db.pool,
        "update profiles set workshop_role='user'"
    )
    .unwrap();
    assert_eq!(
        list(&server).await,
        vec![Row {
            id: FIRST,
            name: "Print Depot".into(),
            homepage: None
        }]
    );
    assert_eq!(
        create(&server, SECOND, fields("No write", None), None)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    for method in [Method::PUT, Method::DELETE] {
        assert_eq!(
            write(&server, method, Some(FIRST), fields("No write", None))
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        list(&server).await,
        vec![Row {
            id: FIRST,
            name: "Print Depot".into(),
            homepage: None
        }]
    );
}

#[tokio::test]
async fn a_stale_expected_profile_cannot_read_or_change_stores_as_the_current_admin() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    saved(create(&server, FIRST, fields("Original", None), None).await).await;
    for (method, id, data) in [
        (Method::GET, None, Value::Null),
        (
            Method::POST,
            None,
            json!({"id": SECOND, "fields": fields("Extra", None), "separate_from": null}),
        ),
        (Method::PUT, Some(FIRST), fields("Renamed", None)),
        (Method::DELETE, Some(FIRST), Value::Null),
    ] {
        let request = authorized(&server, method, id)
            .header("x-filament-if-profile", Uuid::from_u128(42).to_string());
        let request = if data.is_null() {
            request
        } else {
            request.json(&data)
        };
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    let matching = authorized(&server, Method::GET, None)
        .header("x-filament-if-profile", PROFILE.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(matching.status(), StatusCode::OK);
    assert_eq!(
        matching.json::<Vec<Row>>().await.unwrap(),
        vec![Row {
            id: FIRST,
            name: "Original".into(),
            homepage: None,
        }]
    );
}

#[tokio::test]
async fn local_hosts_can_reopen_saved_names_without_inventory_tables_or_cross_installation_reads() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Filament).await;
    saved(
        create(
            &server,
            FIRST,
            fields(" Print Depot ", Some("https://depot.invalid")),
            None,
        )
        .await,
    )
    .await;
    drop(server);

    let restarted = settings(&db.pool, prism3d_host::Product::Filament).await;
    assert_eq!(
        list(&restarted).await,
        vec![Row {
            id: FIRST,
            name: "Print Depot".into(),
            homepage: Some("https://depot.invalid/".into()),
        }]
    );
    let other = database().await;
    user(&other.pool, &[]).await;
    promote(&other.pool).await;
    let other = settings(&other.pool, prism3d_host::Product::Prism3D).await;
    assert_eq!(list(&other).await, vec![]);
    let foreign_session = other
        .client
        .get(format!("{}{PATH}", other.origin))
        .headers(restarted.session())
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_session.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        write(&other, Method::DELETE, Some(FIRST), Value::Null)
            .await
            .status(),
        StatusCode::CONFLICT
    );
}

#[tokio::test]
async fn rename_preserves_identity_and_archive_excludes_the_row_without_deleting_it() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    saved(create(&server, FIRST, fields("Print Depot", None), None).await).await;
    let edit = write(
        &server,
        Method::PUT,
        Some(FIRST),
        fields("Layer Supply", Some("http://supply.invalid/info")),
    )
    .await;
    assert_eq!(edit.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        list(&server).await,
        vec![Row {
            id: FIRST,
            name: "Layer Supply".into(),
            homepage: Some("http://supply.invalid/info".into()),
        }]
    );
    for _ in 0..2 {
        assert_eq!(
            write(&server, Method::DELETE, Some(FIRST), Value::Null)
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
    }
    assert_eq!(list(&server).await, vec![]);
    let archived: (String, bool) = fixture_query!(
        &db.pool,
        query_as,
        fetch_one,
        "select name, archived from saved_stores where id = $1",
        FIRST,
    )
    .unwrap();
    assert_eq!(archived, ("Layer Supply".into(), true));
    let stale = write(
        &server,
        Method::PUT,
        Some(FIRST),
        fields("Cannot reopen", None),
    )
    .await;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["code"],
        "store_changed"
    );
}

#[tokio::test]
async fn similar_store_warning_does_not_write_and_the_confirmed_add_can_be_retried() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    saved(
        create(
            &server,
            FIRST,
            fields("Layer Supply", Some("https://layers.invalid/eu")),
            None,
        )
        .await,
    )
    .await;
    let separate = fields("Print Depot", Some("http://www.layers.invalid/"));
    let response = create(&server, SECOND, separate.clone(), None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({
            "kind": "similar", "same_homepage": true,
            "store": {"id": FIRST, "name": "Layer Supply", "homepage": "https://layers.invalid/eu"}
        })
    );
    assert_eq!(
        list(&server)
            .await
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        [FIRST]
    );
    for _ in 0..2 {
        saved(create(&server, SECOND, separate.clone(), Some(FIRST)).await).await;
    }
    assert_eq!(
        list(&server)
            .await
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        [FIRST, SECOND]
    );
}

#[tokio::test]
async fn concurrent_creates_with_the_same_folded_name_save_only_one_without_confirmation() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    let (one, two) = tokio::join!(
        create(&server, FIRST, fields("Layer Supply", None), None),
        create(&server, SECOND, fields(" LAYER-SUPPLY ", None), None),
    );
    let one = one.json::<Value>().await.unwrap();
    let two = two.json::<Value>().await.unwrap();
    let (saved, warning, winner) = if one["kind"] == "saved" {
        (one, two, FIRST)
    } else {
        (two, one, SECOND)
    };
    assert_eq!(saved, json!({"kind": "saved"}));
    assert_eq!(warning["kind"], "similar");
    assert_eq!(warning["same_homepage"], false);
    assert_eq!(warning["store"]["id"], json!(winner));
    assert_eq!(
        list(&server)
            .await
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        [winner]
    );
}

#[tokio::test]
async fn unusable_names_and_non_web_or_credentialed_homepages_do_not_write() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    for (input, code) in [
        (fields(" \n ", None), "store_name_invalid"),
        (fields(&"x".repeat(121), None), "store_name_invalid"),
        (
            fields("Store", Some("ftp://fixture.invalid")),
            "store_homepage_invalid",
        ),
        (
            fields("Store", Some("https://user:password@fixture.invalid")),
            "store_homepage_invalid",
        ),
        (
            fields("Store", Some("fixture.invalid")),
            "store_homepage_invalid",
        ),
        (
            fields("Store", Some("https://[broken")),
            "store_homepage_invalid",
        ),
    ] {
        let response = create(&server, FIRST, input, None).await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(response.json::<Value>().await.unwrap()["code"], code);
    }
    assert_eq!(list(&server).await, vec![]);
}

#[tokio::test]
async fn an_unavailable_directory_does_not_look_empty_and_a_save_can_be_retried() {
    let db = database().await;
    user(&db.pool, &[]).await;
    promote(&db.pool).await;
    let server = settings(&db.pool, prism3d_host::Product::Prism3D).await;
    fixture_query!(
        execute,
        &db.pool,
        "alter table saved_stores rename to unavailable_stores"
    )
    .unwrap();
    let unavailable = server.get_as_user(PATH).await;
    assert_eq!(unavailable.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let draft = fields("Retry Fixture", None);
    let unavailable = create(&server, FIRST, draft.clone(), None).await;
    assert_eq!(unavailable.status(), StatusCode::INTERNAL_SERVER_ERROR);

    fixture_query!(
        execute,
        &db.pool,
        "alter table unavailable_stores rename to saved_stores"
    )
    .unwrap();
    saved(create(&server, FIRST, draft, None).await).await;
    assert_eq!(
        list(&server).await,
        vec![Row {
            id: FIRST,
            name: "Retry Fixture".into(),
            homepage: None
        }]
    );
}
