use std::{path::PathBuf, sync::Arc};

use axum::http::{HeaderMap, Request, StatusCode, header::COOKIE};
use chrono::{DateTime, Utc};
use filament_service::{BundlePorts, Database, DatabaseConfig, Settings, Sources};
use prism3d_contracts::{
    filament::drying_v1::SessionId, host::identity_v1::Caller,
    observations::dryer_inputs_v1::bind_dryer_reader, snapshots_v1::History,
};
use prism3d_host::{Host, LocalIdentity, Product};
use prism3d_observations::Observations;
use prism3d_storage::registry::LocalRegistry;
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use test_support::Postgres;
use tower::ServiceExt;
use uuid::Uuid;

use super::common;

// This fixture changes archive selection only. The independent detector
// consumes every paired observation, even with graph capture disabled.
pub fn detector() -> filament_service::place_climate::DetectorCapture {
    use filament_service::place_climate::{DetectorCapture, DetectorWindow};
    use prism3d_contracts::observations::capture_v1::Sampling;
    DetectorCapture::new(
        |_| DetectorWindow {
            power: Sampling::Full,
            energy: Some(Sampling::Full),
            interrupted: false,
            guard: Box::new(()),
        },
        |_| panic!("unexpected detector gap"),
    )
}

pub fn id<T: From<Uuid>>(n: u128) -> T {
    Uuid::from_u128(n).into()
}

pub fn at(seconds: i64) -> DateTime<Utc> {
    // The detector and recorder must agree even when the session's normal
    // SQL timestamps cannot represent the exact boundary.
    let nanos = match seconds {
        10 => 123_456_789,
        40 => 100_000_321,
        80 => 111,
        90 => 500,
        _ => 0,
    };
    DateTime::from_timestamp(1_735_689_600 + seconds, nanos).unwrap()
}

macro_rules! inventory {
    ($db:expr, $query:expr, execute) => {
        match $db {
            filament_service::Database::Postgres(pg) => {
                $query.execute(pg).await.unwrap().rows_affected()
            }
            filament_service::Database::Sqlite(sqlite) => {
                $query.execute(sqlite).await.unwrap().rows_affected()
            }
        }
    };
    ($db:expr, $query:expr, $operation:ident) => {
        match $db {
            filament_service::Database::Postgres(pg) => $query.$operation(pg).await.unwrap(),
            filament_service::Database::Sqlite(sqlite) => $query.$operation(sqlite).await.unwrap(),
        }
    };
}
pub(super) use inventory;

pub struct Workshop {
    _files: tempfile::TempDir,
    root: PathBuf,
    servers: Option<[Postgres; 3]>,
    pub host_db: Postgres,
    host: Host,
    cookie: String,
    pub identity: Arc<LocalIdentity>,
    pub admin: Caller,
}

pub struct Owners {
    pub inventory: Database,
    pub observations: Observations,
    pub storage: Arc<LocalRegistry>,
}

impl Owners {
    pub async fn close_inventory(&self) {
        match &self.inventory {
            Database::Postgres(db) => db.close().await,
            Database::Sqlite(db) => db.close().await,
        }
    }
}

impl Workshop {
    pub async fn new() -> Self {
        let files = tempfile::tempdir().unwrap();
        let root = files.path().canonicalize().unwrap();
        tokio::fs::create_dir(root.join("objects")).await.unwrap();
        let servers = match common::machines::selected_engine() {
            printer_service::database::Engine::Sqlite => None,
            printer_service::database::Engine::Postgres => Some([
                test_support::postgres().await,
                test_support::postgres().await,
                test_support::postgres().await,
            ]),
        };
        let host_db = test_support::host_database().await;
        let provider = common::test_provider();
        let cookie = common::admin_cookie(&host_db.pool, provider.id).await;
        let host = Host {
            product: Product::Prism3D,
            pool: host_db.pool.clone().into(),
            grant_fences: Default::default(),
            session_key: Arc::new(*common::session_key()),
            public_url: "https://workshop.example".into(),
            providers: Arc::new(vec![provider]),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            web_index: None,
            login_index: None,
        };
        let identity = Arc::new(LocalIdentity::new(host.clone()));
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, cookie.parse().unwrap());
        let (admin, _) = identity.verified_session(&headers).await.unwrap().unwrap();
        Self {
            _files: files,
            root,
            servers,
            host_db,
            host,
            cookie,
            identity,
            admin,
        }
    }

    fn config(&self) -> DatabaseConfig {
        match &self.servers {
            Some([db, ..]) => DatabaseConfig::Postgres(db.url.clone()),
            None => DatabaseConfig::Sqlite(self.root.join("inventory.sqlite")),
        }
    }

    pub async fn open(&self) -> Owners {
        let inventory = self.config().open().await.unwrap();
        let history = History {
            installation: id(1),
            timeline: id(2),
        };
        let roots = [("primary".into(), self.root.join("objects"))].into();
        let (observations, storage) = match &self.servers {
            Some([_, obs, registry]) => (
                Observations::postgres(&obs.url, history).await.unwrap(),
                LocalRegistry::postgres(registry.pool.clone(), roots)
                    .await
                    .unwrap(),
            ),
            None => {
                let options = SqliteConnectOptions::new()
                    .filename(self.root.join("registry.sqlite"))
                    .create_if_missing(true);
                let pool = SqlitePool::connect_with(options).await.unwrap();
                (
                    Observations::sqlite(&self.root.join("observations.sqlite"), history)
                        .await
                        .unwrap(),
                    LocalRegistry::sqlite(pool, roots).await.unwrap(),
                )
            }
        };
        Owners {
            inventory,
            observations,
            storage: Arc::new(storage),
        }
    }

    // Disable drains a settled page under the same lock as the background
    // worker. No timing assumption about which one actually commits it.
    pub async fn drain(&self, owners: &Owners) -> [SessionId; 2] {
        let (issuer, access) = bind_dryer_reader(id(3));
        let reader = owners.observations.dryer_reader(access);
        let sources = Sources::ordered(
            &owners.inventory,
            issuer,
            Arc::new(reader),
            detector(),
            || at(100),
        )
        .await
        .unwrap();
        let settings = Settings {
            mode: filament_service::Mode::Bundled,
            database: self.config(),
            public_url: self.host.public_url.clone(),
            bind: "127.0.0.1:0".parse().unwrap(),
            catalog: test_support::catalog().to_path_buf(),
            web_root: self.root.clone(),
            tailscale_api: "http://127.0.0.1:9".into(),
        };
        let ports = BundlePorts {
            host: self.host.clone(),
            identity: self.identity.clone(),
            sources,
            machines: None,
            material_wakes: tokio::sync::watch::channel(()).1,
            document: "index.html",
        };
        let (router, _) = filament_service::mount(&settings, owners.inventory.clone(), ports)
            .await
            .unwrap();
        let request = Request::delete("/api/filament/automatic-drying/DRY")
            .header(COOKIE, &self.cookie)
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(
            router.oneshot(request).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let ids: Vec<Uuid> = inventory!(
            &owners.inventory,
            sqlx::query_scalar("select id from dryer_sessions order by started_at"),
            fetch_all
        );
        let sessions: [Uuid; 2] = ids.try_into().unwrap();
        sessions.map(Into::into)
    }
}

pub async fn seed(db: &Database) {
    inventory!(
        db,
        sqlx::query("insert into places (id,code,kind,name) values ($1,'DRY','dryer','Box')")
            .bind(id::<Uuid>(4)),
        execute
    );
    inventory!(db, sqlx::query(
        "insert into place_channels (place_id,revision,role,source_id,generation,device_id,channel_id,assigned_at)
         values ($1,$2,'power',$3,$4,$5,$6,'2025-01-01T00:00:00.000000Z'),
                ($1,$7,'energy',$3,$4,$8,$9,'2025-01-01T00:00:01.000000Z')")
        .bind(id::<Uuid>(4)).bind(id::<Uuid>(5)).bind(id::<Uuid>(6)).bind(id::<Uuid>(7))
        .bind(id::<Uuid>(8)).bind(id::<Uuid>(9)).bind(id::<Uuid>(10)).bind(id::<Uuid>(11))
        .bind(id::<Uuid>(12)), execute);
    inventory!(db, sqlx::query(
        "insert into dryer_settings (place_id,enabled_at,start_watts,standby_watts,start_seconds,stop_seconds,detector,ordered_inputs)
         values ($1,'2025-01-01T00:00:02.000000Z',40,3,10,20,'{\"last\":null,\"phase\":\"Idle\"}',true)")
         .bind(id::<Uuid>(4)), execute);
    inventory!(
        db,
        sqlx::query(
            "insert into spools (id,code,starting_weight_grams,remaining_weight_grams,bought_as)
         values ($1,'A2222',1000,750,'spool')"
        )
        .bind(id::<Uuid>(13)),
        execute
    );
    inventory!(
        db,
        sqlx::query(
            "insert into dryer_visits (place_id,spool_id,arrived_at)
         values ($1,$2,'2025-01-01T00:00:03.000000Z')"
        )
        .bind(id::<Uuid>(4))
        .bind(id::<Uuid>(13)),
        execute
    );
}
