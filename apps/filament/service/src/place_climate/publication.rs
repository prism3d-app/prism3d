//! Source-specific reverse reads. Only the second snapshot holds place locks;
//! the producer must never keep a transaction across provider I/O.

mod temperature;

use std::{collections::HashMap, future::Future, pin::Pin};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    filament::sensor_bindings_v1::{
        SensorBindingAccess, SensorBindingError, SensorBindingGrant, SensorBindingHold,
        SensorBindingSnapshot, SensorBindings, SensorSource,
    },
    observations::{
        dryer_inputs_v1::{DryerInputBinding, DryerInputScope, MeterBinding},
        measurements_v1::{BindingScope, Capability, Resource},
    },
};
use sea_query::{Expr, ExprTrait, JoinType, LockType, Order, Query};
use uuid::Uuid;

use super::channels::{self, Saved};
use crate::database::{Pool, Transaction, query_tx};

/// Give each registered publisher its own source-scoped owner port.
pub struct PublisherBindings {
    pool: Pool,
    access: SensorBindingAccess,
    capture: super::DetectorCapture,
    temperature: temperature::Writes,
}

impl PublisherBindings {
    /// Register a single generation. Retire the registration on replacement.
    #[must_use]
    pub fn new(pool: Pool, access: SensorBindingAccess, capture: super::DetectorCapture) -> Self {
        Self {
            pool,
            access,
            capture,
            temperature: temperature::Writes::default(),
        }
    }

    // The policy-filtered snapshot omits interrupted detectors even before
    // the worker has recorded their review. Check the saved settings instead.
    pub(super) async fn awaiting_review(&self, source: SensorSource) -> sqlx::Result<bool> {
        let mut db = self.pool.read().await?;
        for row in read(&mut db, Selection::Source(source)).await? {
            if row.enabled_at.is_some()
                && row
                    .saved
                    .assignment()?
                    .endpoint
                    .series()
                    .is_some_and(|s| s.capability == Capability::Power)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn snapshot(
        &self,
        db: &mut Transaction<'_>,
        grant: &SensorBindingGrant,
        source: SensorSource,
    ) -> Result<(SensorBindingSnapshot, Vec<Box<dyn Send + Sync>>), SensorBindingError> {
        let rows = read(db, Selection::Source(source))
            .await
            .map_err(unavailable)?;
        let mut places = HashMap::<Uuid, Vec<BindingScope>>::new();
        let mut dryers = Vec::new();
        for row in rows {
            let place = row.saved.place_id;
            let scope = row
                .saved
                .assignment()
                .map_err(unavailable)?
                .scope()
                .ok_or(SensorBindingError::Unavailable)?;
            if let Some(from) = row.enabled_at
                && scope.series.capability == Capability::Power
            {
                dryers.push((place, from));
            }
            places.entry(place).or_default().push(scope);
        }
        // A disabled detector must not even queue samples. Recheck after
        // provider I/O and retain that second fence through the writer commit.
        let mut pairs = Vec::new();
        let mut guards = Vec::new();
        for (place, from) in dryers {
            let scope = pair(place, from, &places[&place]).map_err(unavailable)?;
            if let Ok(guard) = self.capture.hold(scope) {
                pairs.push(scope);
                guards.push(guard);
            }
        }
        let channels = places.into_values().flatten().collect();
        Ok((self.access.snapshot(grant, channels, pairs)?, guards))
    }
}

fn unavailable(error: impl std::fmt::Display) -> SensorBindingError {
    tracing::warn!(%error, "cannot establish place sensor assignments");
    SensorBindingError::Unavailable
}

type Read<'a, T> = Pin<Box<dyn Future<Output = Result<T, SensorBindingError>> + Send + 'a>>;

impl SensorBindings for PublisherBindings {
    fn current<'a>(&'a self, grant: &'a SensorBindingGrant) -> Read<'a, SensorBindingSnapshot> {
        Box::pin(async move {
            let source = self.access.authorize(grant)?;
            let mut db = self.pool.read().await.map_err(unavailable)?;
            Ok(self.snapshot(&mut db, grant, source).await?.0)
        })
    }

    fn hold_unchanged<'a>(
        &'a self,
        grant: &'a SensorBindingGrant,
        before: &'a SensorBindingSnapshot,
    ) -> Read<'a, SensorBindingHold> {
        Box::pin(async move {
            let source = self.access.authorize_snapshot(grant, before)?;
            let mut db = self.pool.begin().await.map_err(unavailable)?;
            super::projection::set_statement_timeout(&mut db)
                .await
                .map_err(unavailable)?;
            lock_published_places(&mut db, before.channels())
                .await
                .map_err(unavailable)?;
            let (current, guards) = self.snapshot(&mut db, grant, source).await?;
            self.access.intersect_under_hold(
                grant,
                before,
                current,
                (std::sync::Mutex::new(db), guards),
            )
        })
    }
}

// New places cannot participate in the intersection. Acquire the old
// ones in stable order, including those with a removed role.
async fn lock_published_places(
    db: &mut Transaction<'_>,
    channels: &[BindingScope],
) -> sqlx::Result<()> {
    let places = channels.iter().filter_map(|row| match row.resource {
        Resource::Place(place) => Some(Uuid::from(place)),
        Resource::Machine(_) => None,
    });
    let _: Vec<Uuid> = query_tx!(
        db,
        Query::select()
            .column("id")
            .from("places")
            .and_where(Expr::col("id").is_in(places))
            .order_by("id", Order::Asc)
            .lock(LockType::NoKeyUpdate),
        query_scalar_with,
        fetch_all
    )?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Row {
    #[sqlx(flatten)]
    saved: Saved,
    enabled_at: Option<DateTime<Utc>>,
}

enum Selection {
    Source(SensorSource),
    Place(Uuid),
}

async fn read(db: &mut Transaction<'_>, selection: Selection) -> sqlx::Result<Vec<Row>> {
    let predicate = match selection {
        Selection::Source(source) => Expr::col("source_id")
            .eq(Uuid::from(source.id))
            .and(Expr::col("generation").eq(Uuid::from(source.generation))),
        Selection::Place(place) => Expr::col(("place_channels", "place_id")).eq(place),
    };
    query_tx!(
        db,
        channels::open()
            .columns(channels::COLUMNS.map(|column| ("place_channels", column)))
            .column("enabled_at")
            .join(
                JoinType::LeftJoin,
                "dryer_settings",
                Expr::col(("place_channels", "place_id"))
                    .equals(("dryer_settings", "place_id"))
                    .and(Expr::col("ordered_inputs"))
                    .and(Expr::col("input_review").not())
            )
            .and_where(predicate),
        query_as_with,
        fetch_all
    )
}

/// Meter edits require a disabled detector. All open assignments must
/// therefore predate enablement, even on restart.
pub(crate) async fn dryer_scope(
    db: &mut Transaction<'_>,
    place: Uuid,
    from: DateTime<Utc>,
) -> sqlx::Result<Option<DryerInputScope>> {
    let mut channels = Vec::new();
    for row in read(db, Selection::Place(place)).await? {
        if let Some(scope) = row.saved.assignment()?.scope() {
            channels.push(scope);
        }
    }
    if !channels
        .iter()
        .any(|row| row.series.capability == Capability::Power)
    {
        return Ok(None);
    }
    pair(place, from, &channels).map(Some)
}

fn pair(
    place: Uuid,
    from: DateTime<Utc>,
    channels: &[BindingScope],
) -> sqlx::Result<DryerInputScope> {
    let meter = |kind| {
        channels
            .iter()
            .find(|row| row.series.capability == kind)
            .map(|row| {
                if !row.contains(from) {
                    return Err(sqlx::Error::Protocol(
                        "meter changed during detection".into(),
                    ));
                }
                Ok(MeterBinding {
                    revision: row.revision,
                    series: row.series,
                })
            })
            .transpose()
    };
    let power = meter(Capability::Power)?.ok_or(sqlx::Error::RowNotFound)?;
    let binding = DryerInputBinding::try_new(place.into(), power, meter(Capability::Energy)?)
        .and_then(|binding| DryerInputScope::try_new(binding, from, None));
    binding.map_err(|error| sqlx::Error::Decode(Box::new(error)))
}
