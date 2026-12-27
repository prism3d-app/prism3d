use super::{
    Expr, ExprTrait, LOCATIONS, LocationId, PostgresQueryBuilder, Query, RegistryError,
    SqliteQueryBuilder, SqlxBinder, Store, Uuid,
};

#[derive(Clone, Copy, Eq, PartialEq, sqlx::FromRow)]
pub(in crate::registry) struct Episodes {
    revision: Uuid,
    pub warning_revision: Option<Uuid>,
    pub low_space_action: Option<Uuid>,
    pub unavailable_action: Option<Uuid>,
}

impl Store {
    // Hold only through Host's receipt commit. Like hold_assignment, SQLite
    // reserves the writer; PostgreSQL locks just the selected location.
    pub(in crate::registry) async fn hold_warning(
        &self,
        action: Uuid,
    ) -> Result<Box<dyn Send>, RegistryError> {
        let begin = match self {
            Self::Sqlite(_) => "BEGIN IMMEDIATE",
            Self::Postgres(_) => "BEGIN",
        };
        let query = Query::select()
            .column("id")
            .from(LOCATIONS)
            .and_where(Expr::col("warning_revision").is_not_null())
            .and_where(
                Expr::col("low_space_action")
                    .eq(action)
                    .and(Expr::col("unavailable_action").is_null())
                    .or(Expr::col("unavailable_action").eq(action)),
            )
            .lock(sea_query::LockType::Share)
            .take();
        with_pool!(self, query, |pool, sql, args| {
            let mut tx = pool.begin_with(begin).await?;
            sqlx::query_with(sql, args)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(RegistryError::Conflict)?;
            Ok(Box::new(tx))
        })
    }

    pub(in crate::registry) async fn episodes(
        &self,
        location: LocationId,
    ) -> Result<Episodes, RegistryError> {
        let query = Query::select()
            .columns([
                "revision",
                "warning_revision",
                "low_space_action",
                "unavailable_action",
            ])
            .from(LOCATIONS)
            .and_where(Expr::col("id").eq(Uuid::from(location)))
            .take();
        with_pool!(self, query, |pool, sql, args| {
            Ok(sqlx::query_as_with(sql, args).fetch_one(pool).await?)
        })
    }

    // Compare both revisions from before the probe. Never hold a writer over
    // the probe, change an Admin's edit token, or overwrite a newer decision.
    pub(in crate::registry) async fn save_episodes(
        &self,
        location: LocationId,
        mut next: Episodes,
    ) -> Result<Episodes, RegistryError> {
        let expected = Expr::col("warning_revision");
        let revision = Uuid::new_v4();
        let query = Query::update()
            .table(LOCATIONS)
            .value("warning_revision", revision)
            .value("low_space_action", next.low_space_action)
            .value("unavailable_action", next.unavailable_action)
            .and_where(Expr::col("id").eq(Uuid::from(location)))
            .and_where(Expr::col("revision").eq(next.revision))
            .and_where(match next.warning_revision {
                Some(revision) => expected.eq(revision),
                None => expected.is_null(),
            })
            .take();
        with_pool!(self, query, |pool, sql, args| {
            let result = sqlx::query_with(sql, args).execute(pool).await?;
            if result.rows_affected() != 1 {
                return Err(RegistryError::Conflict);
            }
            next.warning_revision = Some(revision);
            Ok(next)
        })
    }
}
