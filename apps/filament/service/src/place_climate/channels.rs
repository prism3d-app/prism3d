//! Owner side of devices v1. Lock the place first, including for an empty role.

use std::time::Duration;

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::{
        devices_v1::{
            Assignment, BindingEdit, BindingHold, BindingKey, BindingOwner, Capability, Channel,
            DeviceError, DeviceGrant, Devices, EditHold, Endpoint, Operation, Outlet, Transition,
        },
        identity_v1::{Admission, Caller},
    },
    observations::measurements_v1::{PlaceId, Resource},
};
use sea_query::{Expr, ExprTrait, LockType, Query, SelectStatement};
use uuid::Uuid;

use crate::{
    Mode,
    database::{Engine, Pool, Transaction, clock, query_tx},
};

// Bound pool and place acquisition together. Keep both binding checks
// within Host's one-minute grant margin.
const OWNER_WAIT: Duration = Duration::from_secs(8);

/// Register only with the Filament devices port, never as an HTTP authority.
#[derive(Clone)]
pub struct PlaceChannels {
    pool: Pool,
    mode: Mode,
}

impl PlaceChannels {
    /// Use the same inventory database and release mode as the mounted owner.
    #[must_use]
    pub fn new(pool: Pool, mode: Mode) -> Self {
        Self { pool, mode }
    }

    /// Apply one reviewed selection or detach under Host and inventory fences.
    ///
    /// # Errors
    /// Refuses stale edits, legacy bindings and changes to enabled meters.
    pub async fn edit(
        &self,
        devices: &Devices,
        grant: &DeviceGrant,
        caller: &Caller,
        edit: BindingEdit,
    ) -> Result<Transition, DeviceError> {
        let held = devices.hold_edit(grant, caller, edit).await?;
        let place = place_id(edit.resource)?;
        let (mut db, current) = self.locked(place, edit.capability).await?;
        let at = edit_time(&mut db, place, edit)
            .await
            .map_err(unavailable)?
            .ok_or(DeviceError::BindingChanged)?;
        let revision = edit.selection.map(|_| Uuid::new_v4().into());
        let change = held.transition(current, at, revision)?;
        // Cancellation before writing abandons the edit. Once dispatched,
        // both Host guards must survive to definitive commit or rollback.
        tokio::spawn(commit(db, held, place, change))
            .await
            .map_err(unavailable)?
    }

    pub(super) async fn lookup(
        &self,
        place: PlaceId,
        role: Capability,
    ) -> Result<Option<Assignment>, DeviceError> {
        let (_db, row) = self.locked(place.into(), role).await?;
        Ok(row)
    }

    async fn locked(
        &self,
        place: Uuid,
        role: Capability,
    ) -> Result<(Transaction<'static>, Option<Assignment>), DeviceError> {
        tokio::time::timeout(OWNER_WAIT, async {
            let mut db = self.pool.begin().await.map_err(unavailable)?;
            super::projection::set_statement_timeout(&mut db)
                .await
                .map_err(unavailable)?;
            self.lock(&mut db, place, role).await?;
            let row = find(&mut db, place, role).await?;
            Ok((db, row))
        })
        .await
        .map_err(unavailable)?
    }

    async fn lock(
        &self,
        db: &mut Transaction<'_>,
        place: Uuid,
        capability: Capability,
    ) -> Result<(), DeviceError> {
        let kind = lock_place(db, place).await.map_err(unavailable)?;
        let climate = matches!(
            capability,
            Capability::RelativeHumidity | Capability::Temperature
        );
        match kind.as_deref() {
            Some("dryer") if capability != Capability::Switch => Ok(()),
            Some("shelf" | "cabinet") if climate => Ok(()),
            Some("ams" | "external") if self.mode.has_printers() && climate => Ok(()),
            _ => Err(DeviceError::Forbidden),
        }
    }
}

impl BindingOwner for PlaceChannels {
    fn hold(&self, _: Admission, key: BindingKey) -> Operation<'_, BindingHold> {
        // All workshop viewers may see bound, visible place measurements.
        Box::pin(async move {
            let place = place_id(key.resource)?;
            let (db, current) = self.locked(place, key.capability).await?;
            let row = current
                .filter(|row| row.key() == key)
                .ok_or(DeviceError::BindingChanged)?;
            Ok(BindingHold::new(row, Outlet::ReadOnly, db))
        })
    }
}

async fn commit(
    mut db: Transaction<'static>,
    held: EditHold,
    place: Uuid,
    change: Transition,
) -> Result<Transition, DeviceError> {
    let result = save(&mut db, place, change).await;
    if result.is_ok() {
        db.commit().await.map_err(unavailable)?;
    } else {
        db.rollback().await.map_err(unavailable)?;
    }
    drop(held);
    result.map(|()| change).map_err(unavailable)
}

fn unavailable(error: impl std::fmt::Display) -> DeviceError {
    tracing::warn!(%error, "could not verify place channel");
    DeviceError::Unavailable
}

fn place_id(resource: Resource) -> Result<Uuid, DeviceError> {
    match resource {
        Resource::Place(place) => Ok(place.into()),
        Resource::Machine(_) => Err(DeviceError::Forbidden),
    }
}

pub(super) async fn lock_place(
    db: &mut Transaction<'_>,
    place: Uuid,
) -> sqlx::Result<Option<String>> {
    query_tx!(
        db,
        Query::select()
            .column("kind")
            .from("places")
            .and_where(Expr::col("id").eq(place))
            .lock(LockType::NoKeyUpdate),
        query_scalar_with,
        fetch_optional
    )
}

async fn edit_time(
    db: &mut Transaction<'_>,
    place: Uuid,
    edit: BindingEdit,
) -> sqlx::Result<Option<DateTime<Utc>>> {
    let exists = |table: &'static str| {
        Query::select()
            .expr(Expr::val(1))
            .from(table)
            .and_where(Expr::col("place_id").eq(place))
            .take()
    };
    let mut query = Query::select();
    // BEGIN IMMEDIATE already owns the SQLite writer. Use its microsecond
    // timestamp, not SQLite's millisecond clock, for rapid same-target relinks.
    let at = match db.engine() {
        Engine::Sqlite => db.now(),
        Engine::Postgres => clock(db.engine()),
    };
    query
        .expr(at)
        .and_where(Expr::not_exists(exists(super::store::BINDINGS)));
    if matches!(edit.capability, Capability::Power | Capability::Energy) {
        // Disable and drain under the same place lock before changing either
        // half of a pair. An energy edit never rotates the power revision.
        query.and_where(Expr::not_exists(exists("dryer_settings")));
        if let Some(target) = edit.selection {
            let other = if edit.capability == Capability::Power {
                "energy"
            } else {
                "power"
            };
            let endpoint = target.endpoint;
            let incompatible = open()
                .expr(Expr::val(1))
                .and_where(Expr::col("place_id").eq(place))
                .and_where(Expr::col("role").eq(other))
                .and_where(
                    Expr::col("source_id")
                        .ne(Uuid::from(endpoint.source))
                        .or(Expr::col("generation").ne(Uuid::from(endpoint.generation))),
                )
                .take();
            query.and_where(Expr::not_exists(incompatible));
        }
    }
    query_tx!(db, query, query_scalar_with, fetch_optional)
}

fn role(capability: Capability) -> Result<&'static str, DeviceError> {
    match capability {
        Capability::Power => Ok("power"),
        Capability::Energy => Ok("energy"),
        Capability::Temperature => Ok("temperature"),
        Capability::RelativeHumidity => Ok("humidity"),
        Capability::Switch => Err(DeviceError::Forbidden),
    }
}

pub(super) fn open() -> SelectStatement {
    Query::select()
        .from("place_channels")
        .and_where(Expr::col("retired_at").is_null())
        .take()
}

#[derive(sqlx::FromRow)]
pub(super) struct Saved {
    pub place_id: Uuid,
    role: String,
    revision: Uuid,
    source_id: Uuid,
    generation: Uuid,
    device_id: Uuid,
    channel_id: Uuid,
    assigned_at: DateTime<Utc>,
}

pub(super) const COLUMNS: [&str; 8] = [
    "place_id",
    "role",
    "revision",
    "source_id",
    "generation",
    "device_id",
    "channel_id",
    "assigned_at",
];

impl Saved {
    pub(super) fn assignment(self) -> sqlx::Result<Assignment> {
        let capability = match self.role.as_str() {
            "power" => Capability::Power,
            "energy" => Capability::Energy,
            "temperature" => Capability::Temperature,
            "humidity" => Capability::RelativeHumidity,
            _ => return Err(sqlx::Error::Protocol("unknown place channel".into())),
        };
        Ok(Assignment {
            resource: Resource::Place(self.place_id.into()),
            revision: self.revision.into(),
            endpoint: Endpoint {
                source: self.source_id.into(),
                generation: self.generation.into(),
                channel: Channel {
                    capability,
                    device: self.device_id.into(),
                    id: self.channel_id.into(),
                },
            },
            from: self.assigned_at,
            until: None,
        })
    }
}

async fn find(
    db: &mut Transaction<'_>,
    place: Uuid,
    capability: Capability,
) -> Result<Option<Assignment>, DeviceError> {
    let name = role(capability)?;
    let row: Option<Saved> = query_tx!(
        db,
        open()
            .columns(COLUMNS)
            .and_where(Expr::col("place_id").eq(place))
            .and_where(Expr::col("role").eq(name)),
        query_as_with,
        fetch_optional
    )
    .map_err(unavailable)?;
    row.map(Saved::assignment).transpose().map_err(unavailable)
}

async fn save(db: &mut Transaction<'_>, place: Uuid, change: Transition) -> sqlx::Result<()> {
    if let Some(previous) = change.closed {
        let updated = query_tx!(
            &mut *db,
            Query::update()
                .table("place_channels")
                .value("retired_at", previous.until)
                .and_where(Expr::col("retired_at").is_null())
                .and_where(Expr::col("revision").eq(Uuid::from(previous.revision))),
            query_with,
            execute
        )?;
        if updated.rows_affected() != 1 {
            return Err(sqlx::Error::RowNotFound);
        }
    }
    if let Some(next) = change.opened {
        let endpoint = next.endpoint;
        let channel = endpoint.channel;
        let role =
            role(channel.capability).map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
        query_tx!(
            &mut *db,
            Query::insert()
                .into_table("place_channels")
                .columns(COLUMNS)
                .values_panic([
                    place.into(),
                    role.into(),
                    Uuid::from(next.revision).into(),
                    Uuid::from(endpoint.source).into(),
                    Uuid::from(endpoint.generation).into(),
                    Uuid::from(channel.device).into(),
                    Uuid::from(channel.id).into(),
                    next.from.into(),
                ]),
            query_with,
            execute
        )?;
    }
    crate::changes::queue_places(db, None).await
}
