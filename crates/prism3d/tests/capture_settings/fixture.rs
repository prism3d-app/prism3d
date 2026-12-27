use std::{num::NonZeroU16, sync::Arc};

use printer_service::database::Engine;
use prism3d_contracts::snapshots_v1::History;
use prism3d_host::capture::{Offer, local_routes};
use prism3d_observations::{
    Observations,
    capture::{Recorder, administration},
};
use reqwest::{Response, StatusCode, header::COOKIE};
use serde_json::{Value, json};
use sqlx::{ConnectOptions, sqlite::SqliteConnectOptions};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::common;

pub fn id<T: From<Uuid>>(n: u128) -> T {
    Uuid::from_u128(n).into()
}

enum Storage {
    Sqlite(tempfile::TempDir),
    Postgres(test_support::Postgres),
}

impl Storage {
    async fn open(&self) -> Arc<Observations> {
        let history = History {
            installation: id(1),
            timeline: id(2),
        };
        let owner = match self {
            Self::Sqlite(dir) => {
                Observations::sqlite(&dir.path().join("capture.db"), history).await
            }
            Self::Postgres(db) => Observations::postgres(&db.url, history).await,
        };
        Arc::new(owner.unwrap())
    }
}

pub struct Workshop {
    pub db: common::Database,
    pub app: common::App,
    pub owner: Arc<Observations>,
    storage: Storage,
}

impl Workshop {
    pub async fn archive_recorder(&self) -> (Api, Arc<Mutex<Recorder>>) {
        let identity = self.app.state.identity.clone();
        let recorder = self
            .owner
            .recorder(identity.clone(), NonZeroU16::MIN)
            .await
            .unwrap();
        let recorder = Arc::new(Mutex::new(recorder));
        let settings = prism3d_observations::capture::archive_administration(recorder.clone());
        let routes =
            prism3d_host::capture::local_archive_routes(identity, settings, Offer::Workshop);
        (self.serve(routes).await, recorder)
    }

    pub async fn reopen_with(
        &mut self,
        catalog: Arc<dyn prism3d_contracts::storage::objects_v1::policies::Catalog>,
    ) {
        let owner = Arc::into_inner(self.storage.open().await).unwrap();
        self.owner = Arc::new(owner.with_archive_policies(catalog));
    }

    pub async fn new() -> Self {
        let db = common::database().await;
        let storage = match db.pool.engine() {
            Engine::Sqlite => Storage::Sqlite(tempfile::tempdir().unwrap()),
            Engine::Postgres => Storage::Postgres(test_support::postgres().await),
        };
        let options = common::Options {
            providers: vec![common::test_provider()],
            ..Default::default()
        };
        let app = common::serve_with(&db, options).await;
        let owner = storage.open().await;
        Self {
            db,
            app,
            owner,
            storage,
        }
    }

    pub async fn recorder(&self) -> (Api, Arc<Mutex<Recorder>>) {
        let identity = self.app.state.identity.clone();
        let recorder = self
            .owner
            .recorder(identity.clone(), NonZeroU16::MIN)
            .await
            .unwrap();
        let recorder = Arc::new(Mutex::new(recorder));
        let routes = local_routes(
            identity,
            Some(administration(recorder.clone())),
            Offer::Workshop,
        );
        (self.serve(routes).await, recorder)
    }

    pub async fn restart(&mut self) -> Api {
        self.owner = self.storage.open().await;
        self.recorder().await.0
    }

    pub async fn change_journal(&self, sql: &'static str) {
        match &self.storage {
            Storage::Sqlite(dir) => {
                let mut connection = SqliteConnectOptions::new()
                    .filename(dir.path().join("capture.db"))
                    .connect()
                    .await
                    .unwrap();
                sqlx::query(sql).execute(&mut connection).await.unwrap();
            }
            Storage::Postgres(db) => {
                sqlx::query(sql).execute(&db.pool).await.unwrap();
            }
        }
    }

    pub async fn serve(&self, routes: axum::Router) -> Api {
        let address = common::serve_fake(routes).await;
        Api {
            url: format!("http://{address}/api/settings/capture"),
            client: common::client(),
            cookie: self.admin().await,
        }
    }

    pub async fn admin(&self) -> String {
        common::admin_cookie(&self.db.host_pool, self.app.host.providers[0].id).await
    }
}

pub struct Api {
    url: String,
    client: reqwest::Client,
    pub cookie: String,
}

impl Api {
    pub async fn read(&self) -> Value {
        ok(self.get().await).await
    }

    pub async fn get(&self) -> Response {
        self.client
            .get(&self.url)
            .header(COOKIE, &self.cookie)
            .send()
            .await
            .unwrap()
    }

    pub async fn preview(&self, edit: &Value) -> Response {
        self.client
            .post(format!("{}/preview", self.url))
            .header(COOKIE, &self.cookie)
            .json(edit)
            .send()
            .await
            .unwrap()
    }

    pub async fn put(&self, edit: &Value) -> Response {
        self.client
            .put(&self.url)
            .header(COOKIE, &self.cookie)
            .json(edit)
            .send()
            .await
            .unwrap()
    }

    pub async fn apply(&self, edit: &Value) -> Value {
        accepted(self.put(edit).await, edit).await
    }
}

pub async fn ok(reply: Response) -> Value {
    assert_eq!(reply.status(), StatusCode::OK);
    reply.json().await.unwrap()
}

pub async fn accepted(reply: Response, edit: &Value) -> Value {
    let result = ok(reply).await;
    let revision: Uuid = serde_json::from_value(result["revision"].clone()).unwrap();
    assert_eq!(result, json!({"revision": revision}));
    assert_ne!(result["revision"], edit["revision"]);
    let mut saved = edit.clone();
    saved["revision"] = result["revision"].clone();
    saved
}

pub async fn conflict(reply: Response) {
    assert_eq!(reply.status(), StatusCode::CONFLICT);
    assert_eq!(
        reply.json::<Value>().await.unwrap()["code"],
        "capture_changed"
    );
}
