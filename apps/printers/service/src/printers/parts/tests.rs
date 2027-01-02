use std::sync::{Arc, atomic::Ordering};

use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::Equipment;
use crate::startup_tests::{IdentityFixture, listener, test_runtime};
use crate::test_database::Database;

mod individual;
mod invoice;

struct Workshop {
    _db: Arc<Database>,
    client: Client,
    address: String,
    identity: Arc<IdentityFixture>,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Workshop {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Workshop {
    async fn empty() -> Self {
        Self::start(Arc::new(Database::new().await), Uuid::nil()).await
    }

    async fn as_profile(&self, profile: Uuid) -> Self {
        Self::start(self._db.clone(), profile).await
    }

    async fn start(db: Arc<Database>, profile: Uuid) -> Self {
        let identity = IdentityFixture::for_profile(profile);
        identity.verified_session.store(true, Ordering::SeqCst);
        let identity = Arc::new(identity);
        let catalog = tempfile::tempdir().unwrap();
        let equipment = Equipment::configured(catalog.path(), "off").unwrap();
        let runtime = test_runtime(&db.pool, identity.clone(), equipment).await;
        let (origin, server) = listener(runtime.routes()).await;
        Self {
            _db: db,
            client: Client::new(),
            address: format!("{origin}/api/printers"),
            identity,
            server,
        }
    }

    async fn request(&self, method: Method, path: &str, body: Option<Value>) -> Response {
        self.request_at(method, &format!("/supplies{path}"), body)
            .await
    }

    async fn request_at(&self, method: Method, path: &str, body: Option<Value>) -> Response {
        let mut request = self
            .client
            .request(method, format!("{}{path}", self.address));
        if let Some(body) = body {
            request = request.json(&body);
        }
        request.send().await.unwrap()
    }

    async fn read(&self, path: &str) -> Value {
        self.read_at(&format!("/supplies{path}")).await
    }

    async fn read_at(&self, path: &str) -> Value {
        let response = self.request_at(Method::GET, path, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        response.json().await.unwrap()
    }

    async fn add(&self, body: Value) -> String {
        let response = self.request(Method::POST, "", Some(body)).await;
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let created: Value = serde_json::from_str(&body).unwrap();
        created["id"].as_str().unwrap().to_owned()
    }

    async fn change(&self, item: &str, revision: i32, kind: &str, quantity: i32) -> StatusCode {
        let movement = json!({
            "revision": revision, "kind": kind, "quantity": quantity, "note": "  bin checked  ",
        });
        self.request(Method::POST, &format!("{item}/stock"), Some(movement))
            .await
            .status()
    }
}

#[tokio::test]
async fn a_user_tracks_stock_without_printers_and_cannot_repeat_a_movement() {
    let workshop = Workshop::empty().await;
    let inventory = workshop.read("").await;
    assert_eq!(inventory["items"], json!([]));
    let models = inventory["models"].as_array().unwrap();
    assert!(models.iter().any(|model| model["id"] == "snapmaker-u1"));
    assert!(
        !models
            .iter()
            .any(|model| model["name"] == "Other Moonraker printer")
    );

    let id = workshop
        .add(json!({"name":"  Spare plate  ","on_hand":2}))
        .await;
    let item = format!("/{id}");
    let saved = workshop.read(&item).await;
    assert_eq!(saved["item"]["compatibility"], json!({"kind":"unknown"}));
    assert_eq!(saved["item"].get("category"), Some(&Value::Null));
    assert_eq!(saved["item"]["name"], "Spare plate");
    assert_eq!(saved["history"][0]["kind"], "opening");

    let a = workshop.change(&item, 1, "receipt", 3);
    let b = workshop.change(&item, 1, "receipt", 3);
    let (a, b) = tokio::join!(a, b);
    assert!([a, b].contains(&StatusCode::NO_CONTENT));
    assert!([a, b].contains(&StatusCode::CONFLICT));
    assert_eq!(
        workshop.change(&item, 2, "use", 6).await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        workshop.change(&item, 2, "use", 5).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workshop.change(&item, 3, "return", 1).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        workshop.change(&item, 4, "correction", 0).await,
        StatusCode::NO_CONTENT
    );

    let saved = workshop.read(&item).await;
    assert_eq!(saved["item"]["revision"], 5);
    assert_eq!(saved["item"]["on_hand"], 0);
    let history = saved["history"].as_array().unwrap();
    let changes: Vec<_> = history
        .iter()
        .map(|row| {
            (
                row["kind"].as_str().unwrap(),
                row["previous_count"].as_i64().unwrap(),
                row["on_hand"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        changes,
        [
            ("correction", 1, 0),
            ("return", 0, 1),
            ("use", 5, 0),
            ("receipt", 2, 5),
            ("opening", 0, 2)
        ]
    );
    assert_eq!(history[0]["author_id"], Uuid::nil().to_string());
    assert_eq!(history[0]["note"], "bin checked");
    assert!(
        history[0]["logged_at"]
            .as_str()
            .unwrap()
            .parse::<chrono::DateTime<chrono::Utc>>()
            .is_ok()
    );
    let first = workshop
        .add(json!({"name":"auxiliary fan","on_hand":0}))
        .await;
    let inventory = workshop.read("").await;
    assert_eq!(inventory["items"][0]["id"], first);
    assert_eq!(inventory["items"][1], saved["item"]);
}

#[tokio::test]
async fn editing_metadata_preserves_count_history_and_exact_compatibility() {
    let workshop = Workshop::empty().await;
    workshop.identity.admin.store(true, Ordering::SeqCst);
    let id = workshop
        .add(json!({"name":"Nozzle","on_hand":4,"compatibility":{"kind":"universal"}}))
        .await;
    let item = format!("/{id}");
    assert_eq!(
        workshop.read(&item).await["item"]["compatibility"],
        json!({"kind":"universal"})
    );
    let mut edit = json!({
        "name":"Nozzle 0.4 mm", "revision":1, "unit":"each", "part_number":"ABC-04", "location":"Bin B",
        "seller":"Example Parts", "reorder_level": 4, "category":"cleaning",
        "compatibility":{"kind":"models", "models":["snapmaker-u1","snapmaker-u1","prusa-core-one"]},
        "last_paid":{"amount":"9.1200", "currency":" eur "},
    });
    let response = workshop
        .request(Method::PUT, &item, Some(edit.clone()))
        .await;
    assert_eq!(
        response.status(),
        StatusCode::NO_CONTENT,
        "{}",
        response.text().await.unwrap()
    );
    let saved = workshop.read(&item).await;
    assert_eq!(
        saved["item"],
        json!({
            "id": id, "name":"Nozzle 0.4 mm", "revision":2, "on_hand":4, "unit":"each", "part_number":"ABC-04",
            "location":"Bin B", "seller":"Example Parts", "reorder_level":4, "category":"cleaning",
            "compatibility":{"kind":"models", "models":["prusa-core-one","snapmaker-u1"]},
            "last_paid":{"amount":"9.12","currency":"EUR"},
        })
    );
    assert_eq!(saved["history"].as_array().unwrap().len(), 1);

    assert_eq!(
        workshop
            .request(Method::PUT, &item, Some(edit.clone()))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    edit["revision"] = json!(2);
    edit["on_hand"] = json!(0);
    assert!(
        workshop
            .request(Method::PUT, &item, Some(edit))
            .await
            .status()
            .is_client_error()
    );
    assert_eq!(workshop.read(&item).await, saved);
}

#[tokio::test]
async fn the_published_supply_categories_are_valid_and_can_be_cleared() {
    let workshop = Workshop::empty().await;
    let options = workshop.read("").await;
    let choices = options["categories"].as_array().unwrap();
    assert_eq!(choices.len(), 5);
    for choice in choices {
        let id = workshop
            .add(json!({"name":choice["name"],"on_hand":1,"category":choice["id"]}))
            .await;
        let path = format!("/{id}");
        assert_eq!(workshop.read(&path).await["item"]["category"], choice["id"]);
        let clear = json!({"name":choice["name"],"revision":1,"category":null});
        assert_eq!(
            workshop
                .request(Method::PUT, &path, Some(clear))
                .await
                .status(),
            StatusCode::NO_CONTENT
        );
        let cleared = workshop.read(&path).await;
        assert_eq!(cleared["item"].get("category"), Some(&Value::Null));
        assert_eq!(cleared["item"]["on_hand"], 1);
    }
    let invalid = json!({"name":"Unknown category","on_hand":1,"category":"not_a_category"});
    assert!(
        workshop
            .request(Method::POST, "", Some(invalid))
            .await
            .status()
            .is_client_error()
    );
    assert_eq!(
        workshop.read("").await["items"].as_array().unwrap().len(),
        5
    );
}

#[tokio::test]
async fn invalid_fields_and_unverified_requests_do_not_change_stock() {
    let workshop = Workshop::empty().await;
    for invalid in [
        json!({"name":" ","on_hand":1}),
        json!({"name":"Fan","on_hand":-1}),
        json!({"name":"Fan","on_hand":1,"reorder_level":-1}),
        json!({"name":"Fan","on_hand":1,"location":"bad\0value"}),
        json!({"name":"Fan","on_hand":1,"last_paid":{"amount":"-1","currency":"USD"}}),
        json!({"name":"Fan","on_hand":1,"last_paid":{"amount":"1","currency":"U$D"}}),
        json!({"name":"Fan","on_hand":1,"compatibility":{"kind":"models","models":[]}}),
        json!({"name":"Fan","on_hand":1,"compatibility":{"kind":"models","models":["not-a-model"]}}),
    ] {
        let rejected = workshop.request(Method::POST, "", Some(invalid)).await;
        assert_eq!(rejected.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }
    let linked = json!({"name":"Fan","on_hand":1,"store_id":Uuid::new_v4()});
    assert_eq!(
        workshop
            .request(Method::POST, "", Some(linked))
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(workshop.read("").await["items"], json!([]));
    let missing = format!("/{}", Uuid::new_v4());
    assert_eq!(
        workshop.request(Method::GET, &missing, None).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workshop.change(&missing, 1, "receipt", 1).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        workshop.change(&missing, 0, "receipt", 1).await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        workshop.change(&missing, 1, "receipt", 0).await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let id = workshop.add(json!({"name":"Fan","on_hand":i32::MAX})).await;
    assert_eq!(
        workshop.change(&format!("/{id}"), 1, "receipt", 1).await,
        StatusCode::UNPROCESSABLE_ENTITY
    );

    workshop.identity.denied.store(true, Ordering::SeqCst);
    for (method, path) in [
        (Method::GET, ""),
        (Method::GET, &missing),
        (Method::POST, ""),
        (Method::PUT, &missing),
    ] {
        assert_eq!(
            workshop
                .request(method, path, Some(json!({})))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
}
