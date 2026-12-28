use std::{io::Read, path::PathBuf, time::Duration};

use prism3d_host_db::Pool;
use tempfile::TempDir;
use tokio::io::{AsyncBufRead, Lines};

use crate::{Postgres, postgres};

/// Read the configured origin and whether it is on-host only from a running release's log.
///
/// # Panics
/// Panics if the release does not announce its address or the announcement is malformed.
pub async fn read_workshop_address(log: &mut Lines<impl AsyncBufRead + Unpin>) -> (String, bool) {
    const ANNOUNCEMENT_TIMEOUT: Duration = Duration::from_secs(5);
    tokio::time::timeout(ANNOUNCEMENT_TIMEOUT, find_workshop_address(log))
        .await
        .expect("the release announces its configured workshop address")
}

async fn find_workshop_address(log: &mut Lines<impl AsyncBufRead + Unpin>) -> (String, bool) {
    while let Some(line) = log.next_line().await.expect("read the release log") {
        let mut fields = line
            .split_ascii_whitespace()
            .filter_map(|field| field.split_once('='));
        let Some((_, origin)) = fields.clone().find(|(key, _)| *key == "workshop_origin") else {
            continue;
        };
        let on_host_only = fields
            .find_map(|(key, value)| (key == "on_host_only").then_some(value))
            .expect("the workshop announcement identifies whether the address is on-host only")
            .parse()
            .expect("on_host_only is a boolean");
        return (origin.to_owned(), on_host_only);
    }
    panic!("the release stopped before announcing its workshop address");
}

/// A disposable native PostgreSQL Host for peer fixtures not selecting a Host engine.
pub async fn host_database() -> Postgres {
    let postgres = postgres().await;
    sqlx::migrate!("../../host/service/migrations/postgres")
        .run(&postgres.pool)
        .await
        .expect("Host PostgreSQL migrations");
    postgres
}

/// An isolated Host schema for the Host owner suites. Peer fixtures that call
/// `host_database` explicitly retain their PostgreSQL setup.
pub struct HostDatabase {
    pub pool: Pool,
    location: Location,
}

enum Location {
    Postgres(Postgres),
    Sqlite(TempDir),
}

impl HostDatabase {
    pub async fn start() -> Self {
        let selected = std::env::var_os("HOST_TEST_ENGINE").unwrap_or_else(|| "postgres".into());
        assert!(
            selected == "postgres" || selected == "sqlite",
            "HOST_TEST_ENGINE must be postgres or sqlite"
        );
        if selected == "sqlite" {
            Self::start_sqlite().await
        } else {
            Self::start_postgres().await
        }
    }

    pub async fn start_postgres() -> Self {
        let postgres = host_database().await;
        let database: String = sqlx::query_scalar("select current_database()")
            .fetch_one(&postgres.pool)
            .await
            .expect("a native PostgreSQL connection");
        assert_eq!(postgres.url.rsplit('/').next(), Some(database.as_str()));
        Self {
            pool: postgres.pool.clone().into(),
            location: Location::Postgres(postgres),
        }
    }

    pub async fn start_sqlite() -> Self {
        let folder = tempfile::tempdir().expect("private directory for the Host database");
        let path = folder.path().join("host.sqlite3");
        let pool = Pool::connect(None, &path)
            .await
            .expect("open the Host database");
        sqlx::migrate!("../../host/service/migrations/sqlite")
            .run(pool.sqlite().expect("a native SQLite connection"))
            .await
            .expect("Host SQLite migrations");
        let mut header = [0; 16];
        std::fs::File::open(path)
            .and_then(|mut file| file.read_exact(&mut header))
            .expect("Host SQLite file");
        assert_eq!(&header, b"SQLite format 3\0");
        Self {
            pool,
            location: Location::Sqlite(folder),
        }
    }

    pub fn postgres_url(&self) -> Option<&str> {
        match &self.location {
            Location::Postgres(postgres) => Some(&postgres.url),
            Location::Sqlite(_) => None,
        }
    }

    pub fn sqlite_path(&self) -> Option<PathBuf> {
        match &self.location {
            Location::Postgres(_) => None,
            Location::Sqlite(folder) => Some(folder.path().join("host.sqlite3")),
        }
    }
}
