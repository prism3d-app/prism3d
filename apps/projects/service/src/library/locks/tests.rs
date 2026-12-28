use std::time::Duration;

use super::*;
use crate::test_database::{database, sql};

#[tokio::test]
async fn a_lock_that_runs_out_during_a_long_save_no_longer_stops_it() {
    let db = database().await;
    let pool = &db.pool;
    let [location, project, file, holder, other] = [(); 5].map(|()| Uuid::new_v4());
    sql!(
        pool,
        query,
        "insert into project_storage_locations(id, name, kind) values ($1, 'Archive', 'managed')",
        [location],
        execute
    )
    .unwrap();
    sql!(
        pool,
        query,
        "insert into projects(id, title, location_id) values ($1, 'Bracket', $2)",
        [project, location],
        execute
    )
    .unwrap();
    sql!(
        pool,
        query,
        "insert into project_files(id, project_id, kind, file_name) values ($1, $2, 'source', 'part.cad')",
        [file, project],
        execute
    )
    .unwrap();
    sql!(
        pool,
        query,
        "insert into project_file_locks(file_id, session_id, profile_id, expires_at) values ($1, $2, $3, $4)",
        [file, Uuid::new_v4(), holder, Utc::now() + chrono::TimeDelta::seconds(1)],
        execute
    )
    .unwrap();

    let mut tx = pool.begin().await.unwrap();
    let refused = check(&mut tx, file, other, None).await;
    assert_eq!(refused, Err(ApiError(StatusCode::CONFLICT, TAKEN)));
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(check(&mut tx, file, other, None).await, Ok(()));
}
