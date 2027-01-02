use sea_query::{Expr, ExprTrait};
use serde::Serialize;

use crate::database::{Pool, query_tx};
use crate::error::{ApiResult, internal};

use super::super::wear;
use super::{Part, PartId, PartRow, found, history, parts};

#[derive(Serialize)]
pub(in crate::printers::parts::individual) struct Detail {
    part: Part,
    history: Vec<history::Entry>,
    wear: wear::Totals,
}

pub(in crate::printers::parts::individual) async fn detail(
    pool: &Pool,
    id: PartId,
) -> ApiResult<Detail> {
    let mut tx = pool
        .read()
        .await
        .map_err(internal("open individual part snapshot"))?;
    let select = parts().and_where(Expr::col("id").eq(id.0)).take();
    let row: Option<PartRow> = query_tx!(&mut tx, select, query_as_with, fetch_optional)
        .map_err(internal("read individual printer part"))?;
    let part = found(row)?;
    let history = history::read(&mut tx, id).await?;
    let wear = wear::totals(&mut tx, id.0)
        .await
        .map_err(internal("read individual part wear"))?;
    tx.commit()
        .await
        .map_err(internal("close individual part snapshot"))?;
    Ok(Detail {
        part,
        history,
        wear,
    })
}
