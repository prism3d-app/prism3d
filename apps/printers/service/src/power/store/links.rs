//! Fleet projection of saved roles, including dormant links eligible for
//! Admin removal. Never treat a projected row as a live permission or target.

use std::collections::BTreeMap;

use crate::database::query_pool;

use super::{
    BindingKey, Capability, DeviceError, Expr, ExprTrait, Pool, Query, Resource, TABLE, Uuid,
    database,
};

#[derive(sqlx::FromRow)]
struct Row {
    printer_id: Uuid,
    capability: String,
    revision: Uuid,
    device_id: Uuid,
    device_name: Option<String>,
    channel_id: Uuid,
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::power) struct Role {
    pub key: BindingKey,
    pub device: Uuid,
    pub name: Option<String>,
    pub channel: Uuid,
}

pub(in crate::power) async fn links(pool: &Pool) -> Result<BTreeMap<Uuid, Vec<Role>>, DeviceError> {
    let query = Query::select()
        .columns([
            "printer_id",
            "capability",
            "revision",
            "device_id",
            "device_name",
            "channel_id",
        ])
        .from(TABLE)
        .and_where(Expr::col("until_ns").is_null())
        .order_by("capability", sea_query::Order::Asc)
        .take();
    let rows: Vec<Row> = query_pool!(pool, query, query_as_with, fetch_all).map_err(database)?;
    let mut links = BTreeMap::<Uuid, Vec<Role>>::new();
    for row in rows {
        let capability = match row.capability.as_str() {
            "power" => Capability::Power,
            "energy" => Capability::Energy,
            "switch" => Capability::Switch,
            _ => return Err(DeviceError::Unsupported),
        };
        links.entry(row.printer_id).or_default().push(Role {
            key: BindingKey {
                resource: Resource::Machine(row.printer_id.into()),
                capability,
                revision: row.revision.into(),
            },
            device: row.device_id,
            name: row.device_name,
            channel: row.channel_id,
        });
    }
    Ok(links)
}
