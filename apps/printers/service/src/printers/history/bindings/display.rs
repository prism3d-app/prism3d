//! A Settings read never touches a printer or waits on a polling session.

use std::sync::Arc;

use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity},
    observations::capture_v1::{
        Decision, PolicyError,
        display::{Directory, Labels},
    },
};
use sea_query::{Expr, ExprTrait, JoinType, Query};

use super::{BINDINGS, Binding, columns};
use crate::database::{Pool, query_pool};

/// Bind the saved workshop printer and sensor captions to Capture's Host
/// audience. Personal cloud snapshots are not workshop connections.
pub fn capture_names(pool: Pool, identity: Arc<dyn Identity>) -> Arc<dyn Directory> {
    Arc::new(Printers { pool, identity })
}

struct Printers {
    pool: Pool,
    identity: Arc<dyn Identity>,
}

impl Directory for Printers {
    fn names<'a>(&'a self, caller: &'a Caller) -> Decision<'a, Vec<Labels>> {
        Box::pin(async move {
            self.identity.authorize(caller, Action::Administer).await?;
            current(&self.pool).await.map_err(|cause| {
                tracing::warn!(%cause, "cannot verify printer capture names");
                PolicyError::Unavailable
            })
        })
    }
}

#[derive(sqlx::FromRow)]
struct Row {
    name: String,
    #[sqlx(flatten)]
    binding: Binding,
}

async fn current(pool: &Pool) -> sqlx::Result<Vec<Labels>> {
    let query = Query::select()
        .columns(columns().map(|column| (BINDINGS, column)))
        .column(("printers", "name"))
        .from(BINDINGS)
        .join(
            JoinType::InnerJoin,
            "printers",
            Expr::col((BINDINGS, "printer_id")).equals(("printers", "id")),
        )
        .and_where(
            Expr::col((BINDINGS, "connection_revision"))
                .equals(("printers", "connection_revision")),
        )
        .and_where(Expr::col(("printers", "address")).is_not_null())
        .take();
    let rows: Vec<Row> = query_pool!(pool, query, query_as_with, fetch_all)?;
    rows.into_iter()
        .map(|row| {
            Ok(Labels {
                scope: row.binding.scope()?,
                reading: row.binding.browser_key.as_deref().and_then(caption),
                device: Some(row.name.clone()),
                target: Some(row.name),
                rules: Default::default(),
            })
        })
        .collect()
}

// Keep the card's normalized sensor vocabulary. Unknown graph keys,
// including arbitrary provider-defined fan names, are not display text.
pub(super) fn caption(key: &str) -> Option<String> {
    Some(match key {
        "bed" => "Bed".into(),
        "chamber" => "Chamber".into(),
        "nozzle" => "Nozzle".into(),
        "Left" | "Right" => format!("{key} nozzle"),
        _ if key
            .strip_prefix('T')
            .is_some_and(|n| n.parse::<u32>().is_ok()) =>
        {
            format!("Nozzle {key}")
        }
        _ => match key.strip_prefix("fan:")? {
            fan @ ("Part" | "Auxiliary" | "Auxiliary 2" | "Chamber" | "Heating") => {
                format!("{fan} fan")
            }
            _ => return None,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_heads_keep_their_position_and_provider_keys_stay_private() {
        for (key, expected) in [
            ("Left", "Left nozzle"),
            ("Right", "Right nozzle"),
            ("T2", "Nozzle T2"),
            ("nozzle", "Nozzle"),
            ("fan:Auxiliary 2", "Auxiliary 2 fan"),
        ] {
            assert_eq!(caption(key).as_deref(), Some(expected));
        }
        for private in ["fan:device.local", "T1:fixture", "heater_bed"] {
            assert_eq!(caption(private), None);
        }
    }
}
