//! Public credit inherited by copies and server-generated slices. Walk the
//! existing revision graph, flatten prior copied credit and bound the result.
use sea_query::{
    BinOper, CommonTableExpression, Expr, ExprTrait, Func, JoinType, Query, SelectStatement,
    UnionType, WithClause,
};
use serde_json::Value;
use uuid::Uuid;

use super::{ApiError, Engine, Transaction, query_tx};
use crate::library::store;

mod sqlite_credit;

const CREDITS: &str = "credits";
pub(in crate::library) const SOURCE_CREDITS: &str = "source_credits";
const CREDIT_LIMIT: i64 = 1_048_576;

#[derive(sqlx::FromRow)]
pub(in crate::library) struct Credit {
    pub(in crate::library) supplied: Value,
    pub(in crate::library) embedded: Value,
    pub(in crate::library) sources: Option<Value>,
}

pub(in crate::library) async fn read(
    tx: &mut Transaction<'_>,
    project: Uuid,
    revision: Uuid,
) -> Result<Credit, ApiError> {
    let engine = tx.engine();
    let query = credit_query(engine, project, revision);
    let mut credit: Credit = query_tx!(tx, query, query_as_with, fetch_one)?;
    let sources = credit.sources.as_mut().ok_or_else(ApiError::size_limit)?;
    if engine == Engine::Sqlite {
        sqlite_credit::finish(sources, CREDIT_LIMIT)?;
    }
    Ok(credit)
}

// Freeze only public claims. The source pointer stays on the revision, not
// in the JSON also used in working folders and downloadable archives.
fn credit_query(engine: Engine, project: Uuid, revision: Uuid) -> SelectStatement {
    let ancestors = Query::select()
        .column(("e", "source"))
        .from("required")
        .join_as(
            JoinType::InnerJoin,
            "project_revision_edges",
            "e",
            Expr::col(("e", "child")).equals(("required", "id")),
        )
        .take();
    let required = store::revision_selection(project, revision)
        .column(("r", "id"))
        .union(UnionType::Distinct, ancestors)
        .take();
    let credits = Query::select()
        .columns([("c", "revision_id"), ("c", "attribution")])
        .from("required")
        .join_as(
            JoinType::InnerJoin,
            "project_revision_credits",
            "c",
            Expr::col(("c", "revision_id")).equals(("required", "id")),
        )
        .take();
    let closure = WithClause::new()
        .recursive(true)
        .cte(
            CommonTableExpression::new()
                .table_name("required")
                .column("id")
                .query(required)
                .to_owned(),
        )
        .cte(
            CommonTableExpression::new()
                .table_name(CREDITS)
                .query(credits)
                .to_owned(),
        )
        .cte(
            CommonTableExpression::new()
                .table_name("records")
                .query(credit_records(engine))
                .to_owned(),
        )
        .to_owned();
    let field = |key| {
        Query::select()
            .expr(document_field(key))
            .from(CREDITS)
            .and_where(Expr::col("revision_id").eq(revision))
            .take()
    };
    let (credit_bytes, sources) = match engine {
        Engine::Postgres => (
            Expr::cust("octet_length(credit::text)"),
            Expr::cust("jsonb_agg(credit ORDER BY credit)"),
        ),
        Engine::Sqlite => (
            Expr::cust("length(cast(credit as blob))"),
            Expr::cust("json_group_array(json(credit))"),
        ),
    };
    Query::select()
        .with_cte(closure)
        .expr_as(field("user"), "supplied")
        .expr_as(field("embedded"), "embedded")
        .expr_as(
            Expr::case(credit_bytes.sum().lte(CREDIT_LIMIT), sources),
            "sources",
        )
        .from("records")
        .take()
}

fn document_field(key: &'static str) -> Expr {
    Expr::col("attribution").binary(BinOper::Custom("->"), key)
}

fn credit_records(engine: Engine) -> SelectStatement {
    let mut inherited = Query::select();
    inherited.from(CREDITS);
    let base = match engine {
        Engine::Postgres => {
            inherited.expr(Func::cust("jsonb_array_elements").arg(document_field(SOURCE_CREDITS)));
            Expr::col("attribution").sub(SOURCE_CREDITS)
        }
        Engine::Sqlite => {
            inherited
                .expr(Func::cust("json").arg(Expr::col(("source", "value"))))
                .from_function(
                    Func::cust("json_each").arg(document_field(SOURCE_CREDITS)),
                    "source",
                );
            Func::cust("json_remove")
                .args([Expr::col("attribution"), Expr::val("$.source_credits")])
                .into()
        }
    };
    Query::select()
        .expr_as(base, "credit")
        .from(CREDITS)
        .union(UnionType::Distinct, inherited)
        .take()
}
