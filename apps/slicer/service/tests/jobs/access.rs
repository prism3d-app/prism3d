use super::*;

async fn first_preference_read(db: Database, f: &Fixture) {
    let owner = Slicer::new(db, f.host.clone());
    let router = slicer_service::browser_routes(Some(Arc::new(owner)))
        .layer(axum::Extension(f.user.clone()));
    let request = axum::http::Request::get("/api/slicer/browser-engines")
        .body(axum::body::Body::empty())
        .unwrap();
    let response = tower::ServiceExt::oneshot(router, request).await.unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        serde_json::json!({"profile_scope":USER.0, "revision":Uuid::nil(), "enabled":[]})
    );
}

#[tokio::test]
async fn first_read_resumes_after_sqlx_creates_only_the_migration_table() {
    let pg = test_support::postgres().await;
    let file = tempfile::NamedTempFile::new().unwrap();
    let sqlite = sqlx::SqlitePool::connect(file.path().to_str().unwrap())
        .await
        .unwrap();
    // Stop after SQLx commits its metadata, before any application migration.
    sqlx::migrate!("./migrations/sqlite")
        .run_to(0, &sqlite)
        .await
        .unwrap();
    sqlx::migrate!("./migrations/postgres")
        .run_to(0, &pg.pool)
        .await
        .unwrap();
    let count = "SELECT count(*) FROM _sqlx_migrations";
    let local: i64 = sqlx::query_scalar(count).fetch_one(&sqlite).await.unwrap();
    let remote: i64 = sqlx::query_scalar(count).fetch_one(&pg.pool).await.unwrap();
    assert_eq!((local, remote), (0, 0));
    let f = Fixture::new(false).await;
    first_preference_read(Database::Sqlite(file.path().to_owned()), &f).await;
    first_preference_read(Database::Postgres(pg.url.clone()), &f).await;
}

#[tokio::test]
async fn migration_history_without_its_recorded_tables_is_not_a_fresh_store() {
    let pg = test_support::postgres().await;
    sqlx::migrate!("./migrations/postgres")
        .run_to(1, &pg.pool)
        .await
        .unwrap();
    sqlx::query("DROP TABLE slice_plates, slice_jobs, slice_history, slice_preferences")
        .execute(&pg.pool)
        .await
        .unwrap();
    let f = Fixture::new(false).await;
    let result = Slicer::new(Database::Postgres(pg.url.clone()), f.host)
        .jobs(Engines::new(), f.db.temporary().await)
        .await;
    assert!(matches!(result, Err(StartError::NotDedicated)));
}

#[tokio::test]
async fn browser_preferences_upgrade_without_replacing_the_shared_printer_default() {
    let pg = test_support::postgres().await;
    let file = tempfile::NamedTempFile::new().unwrap();
    let sqlite = sqlx::SqlitePool::connect(file.path().to_str().unwrap())
        .await
        .unwrap();
    let seed =
        "INSERT INTO slice_preferences (target, server) VALUES ('existing', '\"orca_slicer\"')";
    sqlx::migrate!("./migrations/sqlite")
        .run_to(1, &sqlite)
        .await
        .unwrap();
    sqlx::migrate!("./migrations/postgres")
        .run_to(1, &pg.pool)
        .await
        .unwrap();
    sqlx::query(seed).execute(&sqlite).await.unwrap();
    sqlx::query(seed).execute(&pg.pool).await.unwrap();
    let f = Fixture::new(false).await;
    for db in [
        Database::Sqlite(file.path().to_owned()),
        Database::Postgres(pg.url.clone()),
    ] {
        first_preference_read(db, &f).await;
    }
    let query = "SELECT server FROM slice_preferences WHERE target = 'existing'";
    let local: String = sqlx::query_scalar(query).fetch_one(&sqlite).await.unwrap();
    let remote: String = sqlx::query_scalar(query).fetch_one(&pg.pool).await.unwrap();
    assert_eq!(local, "\"orca_slicer\"");
    assert_eq!(remote, local);
}

#[tokio::test]
async fn an_accepted_slice_finishes_privately_after_sign_out_but_cannot_be_read_or_retried() {
    for pg in [false, true] {
        let mut f = Fixture::new(pg).await;
        let job = f.submit(&[FIRST]).await;
        f.tool.mode.store(1, SeqCst);
        let revoke = async {
            f.tool.started.notified().await;
            f.host.version.store(0, SeqCst);
            f.tool.release.notify_one();
        };
        let (done, ()) = together(f.worker.step(), revoke).await;
        assert!(done.unwrap());
        assert!(matches!(
            f.jobs.for_file(&f.user, FILE).await,
            Err(Error::Forbidden)
        ));
        assert!(matches!(
            f.jobs.download(&f.user, JOB, FIRST).await,
            Err(Error::Forbidden)
        ));
        assert!(matches!(
            f.jobs
                .change(&f.user, JOB, job.attempt, Change::Retry)
                .await,
            Err(Error::Forbidden)
        ));
        f.host.version.store(4, SeqCst);
        assert_eq!(f.job().await.phase(), Phase::Sliced);
        assert_eq!(
            f.jobs
                .download(&f.user, JOB, FIRST)
                .await
                .unwrap()
                .content()
                .await,
            vec![4, 42]
        );
    }
}

#[tokio::test]
async fn private_results_do_not_grant_library_writes_and_an_admin_cannot_take_over() {
    let mut f = Fixture::new(false).await;
    let job = f.submit(&[FIRST]).await;
    assert!(f.jobs.for_file(&f.admin, FILE).await.unwrap().is_empty());
    assert!(matches!(
        f.jobs
            .change(&f.admin, JOB, job.attempt, Change::Cancel)
            .await,
        Err(Error::Missing)
    ));
    f.worker.step().await.unwrap();
    assert!(matches!(
        f.jobs.download(&f.admin, JOB, FIRST).await,
        Err(Error::Missing)
    ));
    let other = Save {
        destination: ProjectId(id(99)),
        ..save_intent()
    };
    assert!(matches!(
        f.jobs.save(&f.user, JOB, FIRST, other).await,
        Err(Error::Forbidden)
    ));
    f.host.version.store(0, SeqCst);
    assert!(matches!(
        f.jobs.download(&f.user, JOB, FIRST).await,
        Err(Error::Forbidden)
    ));
    assert!(matches!(
        f.jobs.save(&f.user, JOB, FIRST, save_intent()).await,
        Err(Error::Forbidden)
    ));
}

#[tokio::test]
async fn manufacturer_defaults_yield_to_shared_preferences_then_one_slice_only() {
    for pg in [false, true] {
        let f = Fixture::new(pg).await;
        let mut selection = request();
        for (maker, server) in [
            (Maker::Prusa, Server::PrusaSlicer),
            (Maker::BambuLab, Server::BambuStudio),
            (Maker::Other, Server::OrcaSlicer),
        ] {
            selection.printer.target.maker = maker;
            assert_eq!(
                f.jobs.preferred(&f.user, &selection.printer).await.unwrap(),
                server
            );
        }
        let printer = &selection.printer;
        assert!(matches!(
            f.jobs.prefer(&f.user, printer, Server::BambuStudio).await,
            Err(Error::Forbidden)
        ));
        f.jobs
            .prefer(&f.admin, printer, Server::BambuStudio)
            .await
            .unwrap();
        assert!(matches!(
            f.jobs.availability(&f.user, &selection).await,
            Err(Error::Invalid)
        ));
        selection.settings = Settings::BambuStudio(profiles());
        assert_eq!(
            f.jobs.availability(&f.user, &selection).await.unwrap(),
            Availability::Unavailable(Unavailable::NotInstalled)
        );
        selection.choice = Some(Server::PrusaSlicer);
        selection.settings = Settings::PrusaSlicer(profiles());
        selection.source = Source::Device(DraftId(id(12)));
        let queued = f
            .jobs
            .submit(&f.user, selection.clone(), uploads(&[FIRST]))
            .await
            .unwrap();
        assert_eq!(queued.server, Server::PrusaSlicer);
        assert_eq!(
            f.jobs.for_file(&f.user, selection.source).await.unwrap(),
            [queued]
        );
        assert!(f.jobs.for_file(&f.user, FILE).await.unwrap().is_empty());
        assert_eq!(
            f.jobs.preferred(&f.user, printer).await.unwrap(),
            Server::BambuStudio
        );
        let mut other = selection.clone();
        other.printer.connected = Some(PrinterId(id(32)));
        assert!(matches!(
            f.jobs.availability(&f.user, &other).await,
            Err(Error::Dependency)
        ));
    }
}

#[tokio::test]
async fn a_missing_pinned_version_requires_a_new_slice_and_never_substitutes_the_upgrade() {
    let mut f = Fixture::new(false).await;
    let job = f.submit(&[FIRST]).await;
    f.tool.version.store(1, SeqCst);
    f.worker.step().await.unwrap();
    let failed = f.job().await;
    assert_eq!(failed.phase(), Phase::Failed);
    assert_eq!(
        failed.plates[0].state,
        State::Failed(Failure::Unavailable(Unavailable::VersionChanged))
    );
    assert!(matches!(
        f.jobs
            .change(&f.user, JOB, job.attempt, Change::Retry)
            .await,
        Err(Error::Conflict)
    ));
    let next = Request {
        id: JobId(id(21)),
        ..request()
    };
    f.jobs
        .submit(&f.user, next, uploads(&[FIRST]))
        .await
        .unwrap();
    f.tool.version.store(2, SeqCst);
    f.worker.step().await.unwrap();
    let jobs = f.jobs.for_file(&f.user, FILE).await.unwrap();
    assert_eq!(
        jobs[1].plates[0].state,
        State::Failed(Failure::Unavailable(Unavailable::Isolation))
    );
}

#[tokio::test]
async fn a_full_queue_refuses_more_bytes_and_partial_results_never_publish() {
    let mut f = Fixture::new(false).await;
    let ids: Vec<_> = (1..=16).map(|n| PlateId(id(n))).collect();
    f.submit(&ids).await;
    let next = Request {
        id: JobId(id(19)),
        ..request()
    };
    f.jobs.submit(&f.user, next, uploads(&ids)).await.unwrap();
    let overflow = Request {
        id: JobId(id(20)),
        ..request()
    };
    assert!(matches!(
        f.jobs.submit(&f.user, overflow, uploads(&[FIRST])).await,
        Err(Error::Busy)
    ));
    f.tool.mode.store(3, SeqCst);
    f.worker.step().await.unwrap();
    f.tool.mode.store(4, SeqCst);
    f.worker.step().await.unwrap();
    let jobs = f.jobs.for_file(&f.user, FILE).await.unwrap();
    assert_eq!(jobs.len(), 2);
    assert_eq!(
        jobs[0].plates[0].state,
        State::Failed(Failure::InvalidOutput)
    );
    assert_eq!(jobs[0].plates[1].state, State::Failed(Failure::Limit));
}

#[tokio::test]
async fn a_stuck_tool_times_out_and_does_not_hold_the_next_plate() {
    let mut f = Fixture::new(false).await;
    f.submit(&[FIRST, SECOND]).await;
    f.tool.mode.store(1, SeqCst);
    tokio::time::pause();
    test_support::without_auto_advance(async {
        let clock = async {
            f.tool.started.notified().await;
            // Advance only after the worker's progress commit; advancing
            // during the SQLx acquisition would time out the database instead.
            progress(&f.jobs, &f.user, 0).await;
            tokio::time::advance(Duration::from_secs(1801)).await;
        };
        let (result, ()) = tokio::join!(f.worker.step(), clock);
        result.unwrap();
    })
    .await
    .unwrap();
    tokio::time::resume();
    assert_eq!(
        f.job().await.plates[0].state,
        State::Failed(Failure::Timeout)
    );
    f.tool.mode.store(0, SeqCst);
    f.worker.step().await.unwrap();
    assert_eq!(
        f.jobs
            .download(&f.user, JOB, SECOND)
            .await
            .unwrap()
            .content()
            .await,
        vec![5, 42]
    );
}

#[tokio::test]
async fn refuse_foreign_stores_and_damaged_results() {
    let f = Fixture::new(false).await;
    let path = tempfile::NamedTempFile::new().unwrap();
    let conn = sqlx::SqlitePool::connect(path.path().to_str().unwrap())
        .await
        .unwrap();
    sqlx::query("CREATE TABLE other(id INTEGER)")
        .execute(&conn)
        .await
        .unwrap();
    let foreign = Slicer::new(Database::Sqlite(path.path().to_owned()), f.host.clone())
        .jobs(Engines::new(), f.db.temporary().await)
        .await;
    assert!(matches!(foreign, Err(StartError::NotDedicated)));
    let invalid = Slicer::new(Database::Postgres("postgres://example".into()), f.host)
        .jobs(Engines::new(), f.db.temporary().await)
        .await;
    assert!(matches!(invalid, Err(StartError::Configuration)));
    let mut f = Fixture::new(true).await;
    f.submit(&[FIRST, SECOND]).await;
    f.worker.step().await.unwrap();
    let Db::Postgres(pg, _) = &f.db else {
        unreachable!()
    };
    let output: Uuid = sqlx::query_scalar("SELECT output_id FROM slice_plates WHERE plate=$1")
        .bind(FIRST.0)
        .fetch_one(&pg.pool)
        .await
        .unwrap();
    std::fs::write(
        f.db.root()
            .join("temporary")
            .join(format!(".temporary-{output}")),
        [7_u8, 42],
    )
    .unwrap();
    assert!(matches!(
        f.jobs.download(&f.user, JOB, FIRST).await,
        Err(Error::Integrity)
    ));
    let input: Uuid = sqlx::query_scalar("SELECT input_id FROM slice_plates WHERE plate=$1")
        .bind(SECOND.0)
        .fetch_one(&pg.pool)
        .await
        .unwrap();
    std::fs::write(
        f.db.root()
            .join("temporary")
            .join(format!(".temporary-{input}")),
        [7_u8],
    )
    .unwrap();
    f.worker.step().await.unwrap();
    assert_eq!(
        f.job().await.plates[1].state,
        State::Failed(Failure::InvalidInput)
    );
}
