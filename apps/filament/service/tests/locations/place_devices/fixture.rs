//! Match the native Host engine to Filament's selected engine. No HTTP
//! identity headers, stub permissions or shared owner database.

use axum::http::{HeaderMap, header::COOKIE};
use filament_service::{Database, Engine, Mode, place_climate::PlaceDevices};
use prism3d_contracts::{
    host::{
        devices_v1::{Provider, bind_device_host, bind_devices},
        identity_v1::Caller,
    },
    observations::measurements_v1::ResourceOwner,
};
use prism3d_host::{Host, LocalHomeAssistant, LocalIdentity, Product};
use prism3d_identity::{cookie::Way, cookie_headers::SESSION_COOKIE};
use test_support::HostDatabase;

use super::{Arc, Capability, Ordering, Uuid, conformance::at, peer::Peer};
use crate::{owner_sql, support::OwnerDatabase};
use std::sync::atomic::AtomicI64;

macro_rules! host_write {
    ($pool:expr, $query:expr) => {{
        let count = match $pool {
            prism3d_host::HostPool::Postgres(pool) => {
                $query.execute(pool).await.unwrap().rows_affected()
            }
            prism3d_host::HostPool::Sqlite(pool) => {
                $query.execute(pool).await.unwrap().rows_affected()
            }
        };
        assert_eq!(count, 1);
    }};
}
pub(super) use host_write;

pub(super) struct Workshop {
    pub inventory: OwnerDatabase,
    pub host: Host,
    pub identity: Arc<LocalIdentity>,
    pub admin: Caller,
    pub user: Caller,
    _database: HostDatabase,
}

pub(crate) async fn headers(host: &Host, profile: u128) -> HeaderMap {
    let cookie = test_support::browser_cookie(
        &host.pool,
        &host.session_key,
        Way::Passkey(Uuid::from_u128(profile + 1)),
        Uuid::from_u128(profile),
        0,
    )
    .await;
    let mut headers = HeaderMap::new();
    headers.insert(
        COOKIE,
        format!("{SESSION_COOKIE}={cookie}").parse().unwrap(),
    );
    headers
}

pub(crate) async fn person(host: &Host, identity: &LocalIdentity, n: u128, role: &str) -> Caller {
    let profile = Uuid::from_u128(n);
    let passkey = Uuid::from_u128(n + 1);
    host_write!(
        &host.pool,
        sqlx::query("insert into profiles (id,name,workshop_role) values ($1,$2,$3)")
            .bind(profile)
            .bind(role)
            .bind(role)
    );
    host_write!(
        &host.pool,
        sqlx::query(
            "insert into passkeys (id,profile_id,credential_id,credential,label)
             values ($1,$2,$3,'{}','Fixture')"
        )
        .bind(passkey)
        .bind(profile)
        .bind(passkey.as_bytes().as_slice())
    );
    identity
        .verified_session(&headers(host, n).await)
        .await
        .unwrap()
        .unwrap()
        .0
}

impl Workshop {
    pub async fn new() -> Self {
        let inventory = OwnerDatabase::fresh().await;
        inventory.pool.migrate().await.unwrap();
        let database = match inventory.pool.engine() {
            Engine::Sqlite => HostDatabase::start_sqlite().await,
            Engine::Postgres => HostDatabase::start_postgres().await,
        };
        let host = Host {
            product: Product::Prism3D,
            pool: database.pool.clone(),
            grant_fences: Default::default(),
            session_key: Arc::new([7; 32]),
            public_url: "http://localhost".into(),
            providers: Arc::new(vec![]),
            hosted_approvals: None,
            http: reqwest::Client::new(),
            web_index: None,
            login_index: None,
        };
        let identity = Arc::new(LocalIdentity::new(host.clone()));
        let admin = person(&host, &identity, 10, "admin").await;
        let user = person(&host, &identity, 20, "user").await;
        owner_sql!(
            &inventory.pool,
            sqlx::query(
                "insert into places (id,code,kind,name,column_count,row_count)
                 values ($1,'DRY','dryer','Dryer',null,null), ($2,'SHF','shelf','Shelf',1,1)"
            )
            .bind(Uuid::from_u128(30))
            .bind(Uuid::from_u128(31)),
            execute
        )
        .unwrap();
        Self {
            inventory,
            host,
            identity,
            admin,
            user,
            _database: database,
        }
    }

    pub fn direct(&self, provider: Arc<dyn Provider>) -> PlaceDevices {
        PlaceDevices::local(self.inventory.pool.clone(), Mode::Standalone, |owner| {
            bind_devices(
                ResourceOwner::Filament,
                self.identity.clone(),
                provider,
                owner,
            )
        })
        .unwrap()
    }

    pub async fn revoke(&self) {
        host_write!(
            &self.host.pool,
            sqlx::query("delete from passkeys where id=$1").bind(Uuid::from_u128(11))
        );
    }
}

pub(super) struct Core {
    pub workshop: Workshop,
    pub peer: Peer,
    pub adapter: Arc<LocalHomeAssistant>,
    pub time: Arc<AtomicI64>,
    pub devices: PlaceDevices,
}

impl Core {
    pub async fn start(role: Capability) -> Self {
        let workshop = Workshop::new().await;
        let peer = Peer::start(role, "/api/websocket").await;
        assert_eq!(peer.address, format!("http://127.0.0.1:{}", peer.port));
        host_write!(
            &workshop.host.pool,
            sqlx::query(
                "insert into home_assistant_connection (source_id,revision,url,access_token)
                 values ($1,$2,$3,'fixture')"
            )
            .bind(Uuid::from_u128(1))
            .bind(Uuid::from_u128(2))
            .bind(&peer.address)
        );
        let time = Arc::new(AtomicI64::new(25));
        let clock = time.clone();
        let adapter = Arc::new(
            workshop
                .identity
                .home_assistant_devices(Uuid::from_u128(3).into())
                .with_fixture_clock(Arc::new(move || at(clock.load(Ordering::SeqCst)))),
        );
        let devices = Self::register(&workshop.inventory.pool, adapter.clone());
        Self {
            workshop,
            peer,
            adapter,
            time,
            devices,
        }
    }

    pub fn register(pool: &Database, adapter: Arc<LocalHomeAssistant>) -> PlaceDevices {
        PlaceDevices::local(pool.clone(), Mode::Bundled, |owner| {
            bind_device_host(ResourceOwner::Filament, adapter, owner)
        })
        .unwrap()
    }
}
