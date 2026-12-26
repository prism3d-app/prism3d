use super::{
    BINDING_COLUMNS, Binding, DETAIL_COLUMNS, LOCATIONS, Store, binding_insert, edit_error,
};
use super::{
    Expr, ExprTrait, Location, PostgresQueryBuilder, Query, RegistryError, SqliteQueryBuilder,
    SqlxBinder, Uuid,
};

impl Store {
    pub(in crate::registry) async fn has_bucket_claims(&self) -> Result<bool, RegistryError> {
        let claims = Query::select()
            .expr(1)
            .from(LOCATIONS)
            .and_where(Expr::col("bucket_binding").is_not_null())
            .take();
        let query = Query::select().expr(Expr::exists(claims)).take();
        with_pool!(self, query, |pool, sql, args| {
            Ok(sqlx::query_scalar_with(sql, args).fetch_one(pool).await?)
        })
    }

    /// Remove just this unconfirmed claim after proof no marker PUT began.
    pub(in crate::registry) async fn cancel_bucket_claim(
        &self,
        binding: &Binding,
    ) -> Result<(), RegistryError> {
        let mut delete = Query::delete();
        delete
            .from_table(LOCATIONS)
            .and_where(Expr::col("id").eq(binding.id))
            .and_where(Expr::col("revision").eq(binding.revision))
            .and_where(Expr::col("bucket_ready").eq(false));
        with_pool!(self, delete, |pool, sql, args| {
            let changed = sqlx::query_with(sql, args)
                .execute(pool)
                .await
                .map_err(edit_error)?;
            if changed.rows_affected() != 1 {
                return Err(RegistryError::Conflict);
            }
        });
        Ok(())
    }

    /// Claim the address and marker before touching the remote namespace.
    pub(in crate::registry) async fn claim_bucket(
        &self,
        binding: &Binding,
    ) -> Result<(), RegistryError> {
        let mut insert = Query::insert();
        binding_insert(&mut insert, binding);
        with_pool!(self, insert, |pool, sql, args| {
            sqlx::query_with(sql, args)
                .execute(pool)
                .await
                .map_err(edit_error)?;
        });
        Ok(())
    }

    /// Fence the original attempt's pre-PUT cleanup before a retry can write
    /// the same marker. Concurrent attempts may only confirm their own revision.
    pub(in crate::registry) async fn resume_bucket_claim(
        &self,
        requested: &Binding,
    ) -> Result<Binding, RegistryError> {
        let mut update = Query::update();
        update
            .table(LOCATIONS)
            .value("revision", Uuid::new_v4())
            .and_where(Expr::col("root_key").eq(&requested.root_key))
            .and_where(Expr::col("name").eq(&requested.name))
            .and_where(Expr::col("bucket_binding").eq(requested.bucket_binding.clone()))
            .and_where(Expr::col("bucket_ready").eq(false))
            .returning(
                Query::returning().columns(BINDING_COLUMNS.into_iter().chain(DETAIL_COLUMNS)),
            );
        self.fetch(&update).await?.ok_or(RegistryError::Conflict)
    }

    pub(in crate::registry) async fn confirm_bucket(
        &self,
        binding: &Binding,
        credentials: Vec<u8>,
    ) -> Result<Location, RegistryError> {
        let mut update = Query::update();
        update
            .table(LOCATIONS)
            .value("bucket_ready", true)
            .value("bucket_credentials", credentials)
            .and_where(Expr::col("id").eq(binding.id))
            .and_where(Expr::col("revision").eq(binding.revision))
            .and_where(Expr::col("marker").eq(binding.marker))
            .and_where(Expr::col("root_key").eq(&binding.root_key))
            .and_where(Expr::col("name").eq(&binding.name))
            .and_where(Expr::col("bucket_binding").eq(binding.bucket_binding.clone()))
            .and_where(Expr::col("bucket_credentials").eq(binding.bucket_credentials.clone()))
            .and_where(Expr::col("bucket_ready").eq(false))
            .returning(
                Query::returning().columns(BINDING_COLUMNS.into_iter().chain(DETAIL_COLUMNS)),
            );
        self.fetch(&update)
            .await?
            .map(Binding::location)
            .ok_or(RegistryError::Conflict)
    }

    pub(in crate::registry) async fn rotate_bucket(
        &self,
        binding: &Binding,
        ciphertext: Vec<u8>,
    ) -> Result<Location, RegistryError> {
        let mut update = Query::update();
        update
            .table(LOCATIONS)
            .value("bucket_credentials", ciphertext)
            .value("revision", Uuid::new_v4())
            .and_where(Expr::col("id").eq(binding.id))
            .and_where(Expr::col("revision").eq(binding.revision))
            .and_where(Expr::col("bucket_ready").eq(true))
            .returning(
                Query::returning().columns(BINDING_COLUMNS.into_iter().chain(DETAIL_COLUMNS)),
            );
        self.fetch(&update)
            .await?
            .map(Binding::location)
            .ok_or(RegistryError::Conflict)
    }
}
