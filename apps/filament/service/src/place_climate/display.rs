//! Project only current normalized assignments. Legacy provider names and
//! entity selectors cannot establish an identity in this namespace.

use std::sync::Arc;

use prism3d_contracts::{
    host::identity_v1::{Action, Caller, Identity},
    observations::{
        capture_v1::{
            Decision, PolicyError,
            display::{Directory, Labels},
        },
        measurements_v1::Capability,
    },
};
use sea_query::{Expr, ExprTrait, JoinType};

use super::channels;
use crate::{
    Mode,
    database::{Pool, query_pool},
};

/// Bind Filament's current place and reading captions to Capture's Host audience.
pub fn capture_names(pool: Pool, mode: Mode, identity: Arc<dyn Identity>) -> Arc<dyn Directory> {
    Arc::new(Places {
        pool,
        mode,
        identity,
    })
}

struct Places {
    pool: Pool,
    mode: Mode,
    identity: Arc<dyn Identity>,
}

impl Directory for Places {
    fn names<'a>(&'a self, caller: &'a Caller) -> Decision<'a, Vec<Labels>> {
        Box::pin(async move {
            self.identity.authorize(caller, Action::Administer).await?;
            self.current().await.map_err(|cause| {
                tracing::warn!(%cause, "cannot verify place capture names");
                PolicyError::Unavailable
            })
        })
    }
}

#[derive(sqlx::FromRow)]
struct Row {
    name: String,
    #[sqlx(flatten)]
    saved: channels::Saved,
}

impl Places {
    async fn current(&self) -> sqlx::Result<Vec<Labels>> {
        let mut query = channels::open();
        query
            .columns(channels::COLUMNS.map(|column| ("place_channels", column)))
            .column(("places", "name"))
            .join(
                JoinType::InnerJoin,
                "places",
                Expr::col(("place_channels", "place_id")).equals(("places", "id")),
            );
        if !self.mode.has_printers() {
            query.and_where(Expr::col(("places", "kind")).is_in(["dryer", "cabinet", "shelf"]));
        }
        let rows: Vec<Row> = query_pool!(&self.pool, query, query_as_with, fetch_all)?;
        rows.into_iter()
            .map(|row| {
                let scope = row
                    .saved
                    .assignment()?
                    .scope()
                    .ok_or(sqlx::Error::RowNotFound)?;
                let reading = match scope.series.capability {
                    Capability::Power => "Power in watts",
                    Capability::Energy => "Cumulative energy",
                    Capability::Temperature => "Temperature",
                    Capability::RelativeHumidity => "Relative humidity",
                    Capability::FanSpeed => return Err(sqlx::Error::RowNotFound),
                };
                Ok(Labels {
                    scope,
                    device: None,
                    reading: Some(reading.into()),
                    target: Some(row.name),
                    rules: Default::default(),
                })
            })
            .collect()
    }
}
