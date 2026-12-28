//! A print can use only unique keys on its own connection, bound by opening.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{BindingScope, Capability};
use sea_query::{Expr, ExprTrait, Order};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Binding, bindings, connection, current, display};
use crate::database::{Transaction, query_tx};

// Bound directory work independently of the graph point or archive budgets.
// Refuse an oversized directory rather than miss a duplicate past the limit.
const MAX_CHANNELS: u64 = 256;

#[derive(Serialize)]
pub(in crate::printers) struct Channel {
    pub id: Uuid,
    pub capability: Reading,
    label: Option<String>,
    #[serde(skip)]
    pub key: String,
    #[serde(skip)]
    pub scope: BindingScope,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::printers) enum Reading {
    Temperature,
    FanSpeed,
}

pub(in crate::printers) async fn channels(
    tx: &mut Transaction<'_>,
    printer: Uuid,
    revision: Uuid,
    start: DateTime<Utc>,
) -> sqlx::Result<Vec<Channel>> {
    let query = bindings()
        .and_where(connection(printer, revision))
        .and_where(current())
        .and_where(Expr::col("browser_key").is_not_null())
        .order_by("capability", Order::Asc)
        .order_by("channel", Order::Asc)
        .limit(MAX_CHANNELS + 1)
        .take();
    let rows: Vec<Binding> = query_tx!(tx, query, query_as_with, fetch_all)?;
    if rows.len() as u64 > MAX_CHANNELS {
        return Err(sqlx::Error::Protocol(
            "print channel budget exceeded".into(),
        ));
    }

    // Count aliases before filtering on time, just like resolve(). A later
    // sensor reusing the key must not make it safe to select the older one.
    let mut counts = HashMap::new();
    for key in rows.iter().filter_map(|row| row.browser_key.as_deref()) {
        *counts.entry(key).or_insert(0) += 1;
    }
    let mut result = Vec::new();
    for row in &rows {
        let Some(key) = row.browser_key.as_deref() else {
            continue;
        };
        let scope = row.scope()?;
        if key.trim().is_empty() || counts.get(key) != Some(&1) || !scope.contains(start) {
            continue;
        }
        result.push(Channel {
            id: row.channel,
            capability: match scope.series.capability {
                Capability::FanSpeed => Reading::FanSpeed,
                Capability::Temperature => Reading::Temperature,
                _ => continue,
            },
            label: display::caption(key),
            key: key.to_owned(),
            scope,
        });
    }
    Ok(result)
}
