//! Deployment-local roster review and operator recovery.
use prism3d_host_db::{Pool, query_pool, query_tx};
use sea_query::{Expr, ExprTrait, Order, Query};
use serde::Serialize;
use sqlx::types::Json;
use uuid::Uuid;

use crate::PermissionError as Error;
use crate::database::printer_ids;
use crate::profiles::{code_hash, lock_join_codes, new_code};

#[derive(Serialize, sqlx::FromRow)]
pub struct Profile {
    id: Uuid,
    name: String,
    workshop_role: String,
    suspended: bool,
    printer_ids: Option<Json<Vec<Uuid>>>,
}

/// List local profiles for the deployment operator.
///
/// # Errors
/// Returns a database error if the roster cannot be read.
pub async fn roster(pool: &Pool) -> Result<Vec<Profile>, Error> {
    let select = Query::select()
        .columns(["id", "name", "workshop_role", "suspended"])
        .expr_as(printer_ids(pool.engine(), "printer_ids"), "printer_ids")
        .from("profiles")
        .order_by("id", Order::Asc)
        .take();
    Ok(query_pool!(pool, select, query_as_with, fetch_all)?)
}

/// Explicit deployment recovery creates a NEW Admin. No existing profile,
/// private connection or project membership changes hands.
pub async fn recovery_code(pool: &Pool) -> Result<String, Error> {
    let mut tx = pool.begin().await?;
    lock_join_codes(&mut tx).await?;
    if !crate::profiles::any_profiles((&mut tx).into()).await? {
        return Err(Error::Conflict);
    }
    let delete = Query::delete()
        .from_table("join_codes")
        .and_where(Expr::col("kind").eq("admin_recovery"))
        .take();
    query_tx!(&mut tx, delete, query_with, execute)?;
    let code = new_code();
    let insert = Query::insert()
        .into_table("join_codes")
        .columns(["id", "code_hash", "kind", "expires_at"])
        .values_panic([
            Expr::val(Uuid::new_v4()),
            Expr::val(code_hash(&code)),
            Expr::val("admin_recovery"),
            super::device_codes::ten_minutes_from_now(tx.engine()),
        ])
        .take();
    query_tx!(&mut tx, insert, query_with, execute)?;
    tx.commit().await?;
    Ok(code)
}
