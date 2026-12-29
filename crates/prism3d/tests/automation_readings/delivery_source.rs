use super::*;

#[tokio::test]
async fn a_rotated_home_assistant_source_cannot_inherit_the_destination_selection() {
    let release = Release::new(ReleaseProduct::Filament).await;
    let mut loopback = Provider::start().await;
    let w = &release.site.workshop;
    let revision = id(911);
    let insert = "insert into home_assistant_connection (source_id,url,access_token,revision) values ($1,$2,$3,$4)";
    let rotate = "update home_assistant_connection set revision=$1";
    match &w.people.pool {
        prism3d_host::HostPool::Sqlite(db) => {
            sqlx::query(insert)
                .bind(id(910))
                .bind(&loopback.address)
                .bind("fixture-token")
                .bind(revision)
                .execute(db)
                .await
                .unwrap();
        }
        prism3d_host::HostPool::Postgres(db) => {
            sqlx::query(insert)
                .bind(id(910))
                .bind(&loopback.address)
                .bind("fixture-token")
                .bind(revision)
                .execute(db)
                .await
                .unwrap();
        }
    }
    assert_eq!(
        release
            .request(Some(json!({
                "action":"add", "name":"Bench", "enabled":true,
                "target":{"provider":"home_assistant", "source_revision":revision}
            })))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    let destination = release.selections().await[0];
    let runtime = release.open().await;
    runtime
        .rules()
        .save(&w.admin, DRYING, None, to(drying(), destination))
        .await
        .unwrap();

    // Seed the committed source change before the next owner pass.
    match &w.people.pool {
        prism3d_host::HostPool::Sqlite(db) => {
            sqlx::query(rotate).bind(id(912)).execute(db).await.unwrap();
        }
        prism3d_host::HostPool::Postgres(db) => {
            sqlx::query(rotate).bind(id(912)).execute(db).await.unwrap();
        }
    }
    release.site.finish_drying().await;
    runtime.reconcile().await.unwrap();
    assert_eq!(
        runtime.rules().list(&w.other).await.unwrap()[0].problem,
        Some(Problem::Missing)
    );
    assert!(
        runtime
            .rules()
            .history(&w.other, DRYING)
            .await
            .unwrap()
            .is_empty()
    );
    loopback.silent();
}
