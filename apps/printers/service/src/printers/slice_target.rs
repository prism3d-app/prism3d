//! Only the private Workspace socket can ask about a shared fleet target.
//! No device access, personal account lookup or assignment decision.

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::post,
};
use prism3d_contracts::slicer_v2::Maker;
use serde::Deserialize;
use uuid::Uuid;

use super::{models, store};
use crate::{
    database::Pool,
    error::{ApiError, ApiResult, internal},
};

// One escaped model ID (up to 256 bytes before encoding) and a maker tag.
const SELECTION_BYTES: usize = 1024;

/// Serve the shared printer check separately from every workshop API.
pub fn slice_target_routes(pool: Pool) -> Router {
    Router::new()
        .route("/v1/slice-target/{id}", post(check))
        .layer(DefaultBodyLimit::max(SELECTION_BYTES))
        .with_state(pool)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    maker: Maker,
    model: String,
}

async fn check(
    State(pool): State<Pool>,
    Path(id): Path<Uuid>,
    Json(selection): Json<Selection>,
) -> ApiResult<StatusCode> {
    let key = store::shared_model(&pool, id.into())
        .await
        .map_err(internal("read shared slice target"))?;
    // Never use the fleet artwork's generic fallback as a verified model.
    let model = key
        .as_deref()
        .and_then(models::find)
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    let maker = model
        .maker()
        .ok_or(ApiError::Status(StatusCode::NOT_FOUND))?;
    if model.id != selection.model || maker != selection.maker {
        return Err(ApiError::Status(StatusCode::UNPROCESSABLE_ENTITY));
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{database::query_pool, test_database::Database};
    use sea_query::{Expr, ExprTrait, Query};

    async fn decision(pool: &Pool, id: Uuid, maker: Maker, model: &str) -> StatusCode {
        let selection = Selection {
            maker,
            model: model.into(),
        };
        match check(State(pool.clone()), Path(id), Json(selection)).await {
            Ok(status) | Err(ApiError::Status(status)) => status,
            Err(other) => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn only_an_exact_shared_catalog_entry_is_selectable_even_offline() {
        let db = Database::new().await;
        let pool = &db.pool;
        let id = Uuid::new_v4();
        let target = || decision(pool, id, Maker::Prusa, "prusa-mk4s");
        assert_eq!(target().await, StatusCode::NOT_FOUND);
        let insert = Query::insert()
            .into_table("printers")
            .columns(["id", "name", "model", "status"])
            .values_panic([
                Expr::val(id),
                Expr::val("Example"),
                Expr::val("prusa-mk4s"),
                Expr::val("unavailable"),
            ])
            .take();
        query_pool!(pool, insert, query_with, execute).unwrap();
        assert_eq!(target().await, StatusCode::NOT_FOUND);
        for (model, maker, expected) in [
            ("bambu-a1", Maker::BambuLab, StatusCode::NO_CONTENT),
            ("snapmaker-u1", Maker::Other, StatusCode::NO_CONTENT),
            ("other-moonraker", Maker::Other, StatusCode::NOT_FOUND),
            ("retired", Maker::Other, StatusCode::NOT_FOUND),
            ("prusa-mk4s", Maker::Prusa, StatusCode::NO_CONTENT),
        ] {
            let update = Query::update()
                .table("printers")
                .value("address", "fixture")
                .value("model", model)
                .and_where(Expr::col("id").eq(id))
                .take();
            query_pool!(pool, update, query_with, execute).unwrap();
            assert_eq!(decision(pool, id, maker, model).await, expected);
        }
        assert_eq!(
            decision(pool, id, Maker::Prusa, "prusa-mk4").await,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            decision(pool, id, Maker::Other, "prusa-mk4s").await,
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}
