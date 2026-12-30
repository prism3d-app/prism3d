use super::*;

#[tokio::test]
async fn losing_the_roster_after_setup_never_reopens_it_even_after_restart() -> sqlx::Result<()> {
    let database = database().await;
    let pool = &database.pool;
    let admin = ada(pool).await?;
    fixture_query!(
        execute,
        pool,
        "update profiles set suspended=true where id=$1",
        admin
    )?;
    assert!(profiles::setup_code(pool).await?.is_none());
    fixture_query!(execute, pool, "delete from profiles")?;
    close(pool).await;

    let path = database.sqlite_path().unwrap_or_default();
    let pool = HostPool::connect_existing(database.postgres_url(), &path).await?;
    prism3d_host::migrate(&pool).await.unwrap();
    assert!(profiles::setup_code(&pool).await?.is_none());
    let recovery = bootstrap::recovery_code(&pool).await.unwrap();
    assert!(profiles::setup_code(&pool).await?.is_none());
    let code = profiles::good_code(&pool, &recovery).await?.unwrap();
    let replacement = enroll(&pool, "Grace", code).await?;
    assert_ne!(replacement, admin);
    assert_eq!(role(&pool, replacement).await?, "admin");
    Ok(())
}

#[tokio::test]
async fn a_restored_startup_code_cannot_be_redeemed_after_roster_loss() -> sqlx::Result<()> {
    let database = database().await;
    let pool = &database.pool;
    let code = profiles::setup_code(pool).await?.unwrap();
    let id = profiles::good_code(pool, &code).await?.unwrap();
    initial_profile(pool, "Ada", id).await?.unwrap();
    fixture_query!(execute, pool, "delete from profiles")?;
    fixture_query!(
        execute,
        pool,
        "insert into join_codes(id,code_hash,kind) values($1,$2,'setup')",
        id,
        profiles::code_hash(&code),
    )?;
    assert!(profiles::good_code(pool, &code).await?.is_none());
    assert!(initial_profile(pool, "Grace", id).await?.is_none());
    assert!(profiles::setup_code(pool).await?.is_none());
    let retained: i64 = fixture_query!(
        pool,
        query_scalar,
        fetch_one,
        "select count(*) from join_codes where kind='setup'"
    )?;
    assert_eq!(retained, 0);
    Ok(())
}

#[tokio::test]
async fn failed_enrollment_rolls_back_initialization_with_the_code() -> sqlx::Result<()> {
    let database = database().await;
    let pool = &database.pool;
    let code = profiles::setup_code(pool).await?.unwrap();
    let id = profiles::good_code(pool, &code).await?.unwrap();
    let mut tx = pool.begin().await?;
    assert!(profiles::join(&mut tx, id, Uuid::new_v4(), "Ada").await?);
    tx.rollback().await?;
    assert_eq!(profiles::good_code(pool, &code).await?, Some(id));
    assert!(matches!(
        bootstrap::recovery_code(pool).await,
        Err(PermissionError::Conflict)
    ));
    let admin = initial_profile(pool, "Ada", id).await?.unwrap();
    assert_eq!(role(pool, admin).await?, "admin");
    Ok(())
}

#[tokio::test]
async fn missing_initialization_is_not_a_new_installation() -> sqlx::Result<()> {
    let database = database().await;
    let pool = &database.pool;
    let code = setup(pool).await?;
    fixture_query!(execute, pool, "delete from workshop_initialization")?;
    assert!(matches!(
        profiles::setup_code(pool).await,
        Err(sqlx::Error::RowNotFound)
    ));
    assert!(matches!(
        bootstrap::recovery_code(pool).await,
        Err(PermissionError::Database(sqlx::Error::RowNotFound))
    ));
    assert!(initial_profile(pool, "Grace", code).await?.is_none());
    assert!(joinable(pool).await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn contradictory_marker_and_roster_do_not_authorize_setup_or_recovery() -> sqlx::Result<()> {
    let database = database().await;
    let pool = &database.pool;
    ada(pool).await?;
    fixture_query!(
        execute,
        pool,
        "update workshop_initialization set initialized=false"
    )?;
    assert!(matches!(
        profiles::setup_code(pool).await,
        Err(sqlx::Error::RowNotFound)
    ));
    assert!(matches!(
        bootstrap::recovery_code(pool).await,
        Err(PermissionError::Database(sqlx::Error::RowNotFound))
    ));
    Ok(())
}
