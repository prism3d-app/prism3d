//! Lock order: Host permission, provider, cutover (edits only), shared
//! printer. The printer row protects even an absent role and excludes
//! replacement/deletion. SQLite reserves its writer instead.

mod links;
pub(super) use links::{Role, links};

use chrono::{DateTime, Utc};
use prism3d_contracts::{
    host::devices_v1::{
        Assignment, BindingEdit, BindingKey, Capability, Channel, DeviceError, EditHold, Endpoint,
        Transition,
    },
    machines::MachineId,
    observations::measurements_v1::Resource,
};
use sea_query::{Expr, ExprTrait, Func, LockType, Query, SelectStatement};
use uuid::Uuid;

use crate::{
    database::{Engine, Pool, Transaction, query_tx},
    home_assistant::power::store::{begin_guarded, legacy_present, lock_cutover},
};

const TABLE: &str = "printer_power_assignments";

pub(super) async fn assigned(pool: &Pool) -> Result<bool, DeviceError> {
    let query = Query::select().expr(Expr::exists(open())).take();
    crate::query_pool!(pool, query, query_scalar_with, fetch_one).map_err(database)
}

pub(crate) fn open() -> SelectStatement {
    Query::select()
        .expr(1)
        .from(TABLE)
        .and_where(Expr::col("until_ns").is_null())
        .take()
}

fn database(error: sqlx::Error) -> DeviceError {
    tracing::warn!(%error, "cannot verify printer power assignment");
    DeviceError::Unavailable
}

fn assignment_error(error: sqlx::Error) -> DeviceError {
    if error
        .as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
    {
        DeviceError::Ambiguous
    } else {
        database(error)
    }
}

fn machine(resource: Resource) -> Result<MachineId, DeviceError> {
    match resource {
        Resource::Machine(id) => Ok(id),
        Resource::Place(_) => Err(DeviceError::Forbidden),
    }
}

fn role(capability: Capability) -> Result<&'static str, DeviceError> {
    match capability {
        Capability::Power => Ok("power"),
        Capability::Energy => Ok("energy"),
        Capability::Switch => Ok("switch"),
        Capability::Temperature | Capability::RelativeHumidity => Err(DeviceError::Unsupported),
    }
}

pub(super) async fn lock_printer(
    tx: &mut Transaction<'_>,
    machine: MachineId,
    lock: LockType,
) -> Result<Uuid, DeviceError> {
    let mut query = Query::select()
        .column("connection_revision")
        .from("printers")
        .and_where(Expr::col("id").eq(Uuid::from(machine)))
        .take();
    if tx.engine() == Engine::Postgres {
        query.lock(lock);
    }
    let revision: Option<Uuid> =
        query_tx!(tx, query, query_scalar_with, fetch_optional).map_err(database)?;
    revision.ok_or(DeviceError::BindingChanged)
}

#[derive(sqlx::FromRow)]
struct Saved {
    revision: Uuid,
    connection_revision: Uuid,
    source_id: Uuid,
    generation: Uuid,
    device_id: Uuid,
    channel_id: Uuid,
    from_ns: i64,
}

impl Saved {
    // A Settings edit changes roles on one reviewed device, never its owner
    // or source. Remove a dormant link before selecting another device.
    fn same_device(&self, connection: Uuid, endpoint: Endpoint) -> bool {
        self.connection_revision == connection
            && self.device_id == Uuid::from(endpoint.channel.device)
            && self.source_id == Uuid::from(endpoint.source)
            && self.generation == Uuid::from(endpoint.generation)
    }

    fn assignment(&self, id: MachineId, capability: Capability) -> Assignment {
        Assignment {
            resource: Resource::Machine(id),
            revision: self.revision.into(),
            endpoint: Endpoint {
                source: self.source_id.into(),
                generation: self.generation.into(),
                channel: Channel {
                    device: self.device_id.into(),
                    capability,
                    id: self.channel_id.into(),
                },
            },
            from: DateTime::from_timestamp_nanos(self.from_ns),
            until: None,
        }
    }
}

fn slot(id: MachineId, capability: Capability) -> Result<Expr, DeviceError> {
    Ok(Expr::col("printer_id")
        .eq(Uuid::from(id))
        .and(Expr::col("capability").eq(role(capability)?)))
}

async fn saved(
    tx: &mut Transaction<'_>,
    id: MachineId,
    capability: Capability,
) -> Result<Option<Saved>, DeviceError> {
    let mut query = Query::select()
        .columns([
            "revision",
            "connection_revision",
            "source_id",
            "generation",
            "device_id",
            "channel_id",
            "from_ns",
        ])
        .from(TABLE)
        .and_where(slot(id, capability)?)
        .and_where(Expr::col("until_ns").is_null())
        .take();
    if tx.engine() == Engine::Postgres {
        query.lock(LockType::Share);
    }
    query_tx!(tx, query, query_as_with, fetch_optional).map_err(database)
}

pub(super) async fn key(
    pool: &Pool,
    id: MachineId,
    capability: Capability,
) -> Result<Option<BindingKey>, DeviceError> {
    let mut tx = begin_guarded(pool).await.map_err(database)?;
    lock_printer(&mut tx, id, LockType::Share).await?;
    Ok(saved(&mut tx, id, capability)
        .await?
        .map(|row| row.assignment(id, capability).key()))
}

pub(super) async fn hold(
    pool: &Pool,
    key: BindingKey,
) -> Result<(Assignment, Transaction<'static>), DeviceError> {
    let id = machine(key.resource)?;
    let mut tx = begin_guarded(pool).await.map_err(database)?;
    let connection = lock_printer(&mut tx, id, LockType::Share).await?;
    let row = saved(&mut tx, id, key.capability)
        .await?
        .filter(|row| {
            row.connection_revision == connection && row.revision == Uuid::from(key.revision)
        })
        .ok_or(DeviceError::BindingChanged)?;
    let assignment = row.assignment(id, key.capability);
    if key.capability == Capability::Switch {
        exclusive(&mut tx, assignment).await?;
    }
    Ok((assignment, tx))
}

/// Keep the printer fence through the caller's policy check and write.
pub(super) async fn meter(
    tx: &mut Transaction<'_>,
    id: Uuid,
    revision: Uuid,
) -> Result<Option<Assignment>, DeviceError> {
    let id = id.into();
    let connection = match lock_printer(tx, id, LockType::Share).await {
        Ok(connection) => connection,
        Err(DeviceError::BindingChanged) => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(saved(tx, id, Capability::Power)
        .await?
        .filter(|row| row.connection_revision == connection && row.revision == revision)
        .map(|row| row.assignment(id, Capability::Power)))
}

// The partial unique index excludes a concurrent second owner. Recheck
// ownership at command time too, including the incompatible legacy scheme.
async fn exclusive(tx: &mut Transaction<'_>, assignment: Assignment) -> Result<(), DeviceError> {
    let endpoint = assignment.endpoint;
    let other = open()
        .and_where(Expr::col("capability").eq("switch"))
        .and_where(Expr::col("source_id").eq(Uuid::from(endpoint.source)))
        .and_where(Expr::col("generation").eq(Uuid::from(endpoint.generation)))
        .and_where(Expr::col("device_id").eq(Uuid::from(endpoint.channel.device)))
        .and_where(Expr::col("channel_id").eq(Uuid::from(endpoint.channel.id)))
        .and_where(Expr::col("revision").ne(Uuid::from(assignment.revision)))
        .take();
    let query = Query::select().expr(Expr::exists(other)).take();
    let shared: bool = query_tx!(tx, query, query_scalar_with, fetch_one).map_err(database)?;
    if shared || legacy_present(tx).await.map_err(database)? {
        return Err(DeviceError::Ambiguous);
    }
    Ok(())
}

pub(super) struct Staged {
    tx: Transaction<'static>,
    hold: EditHold,
    transitions: Vec<Transition>,
    label: Option<String>,
    connection: Uuid,
    at: i64,
}

pub(super) async fn stage(
    pool: &Pool,
    hold: EditHold,
    label: Option<String>,
    clock: &(dyn Fn() -> DateTime<Utc> + Send + Sync),
) -> Result<Staged, DeviceError> {
    let id = machine(
        hold.edits()
            .first()
            .ok_or(DeviceError::Unsupported)?
            .resource,
    )?;
    let selected = hold.edits().iter().find_map(|edit| edit.selection);
    let mut tx = begin_guarded(pool).await.map_err(database)?;
    lock_cutover(&mut tx).await.map_err(database)?;
    if selected.is_some() && legacy_present(&mut tx).await.map_err(database)? {
        return Err(DeviceError::Ambiguous);
    }
    let connection = lock_printer(&mut tx, id, LockType::Update).await?;
    let now = clock();
    let at = now.timestamp_nanos_opt().ok_or(DeviceError::Unavailable)?;
    Staged {
        tx,
        hold,
        transitions: Vec::new(),
        label,
        connection,
        at,
    }
    .prepare(id, now)
    .await
}

impl Staged {
    async fn prepare(mut self, id: MachineId, now: DateTime<Utc>) -> Result<Self, DeviceError> {
        let selected = self.hold.edits().iter().find_map(|edit| edit.selection);
        for &edit in self.hold.edits() {
            let current = saved(&mut self.tx, id, edit.capability).await?;
            if let (Some(target), Some(old)) = (selected, &current)
                && self.hold.edits().len() > 1
                && !old.same_device(self.connection, target.endpoint)
            {
                return Err(DeviceError::BindingChanged);
            }
            // A full Settings edit compares even omitted slots: a concurrent
            // assignment must not be overwritten or left behind on detach.
            if matches!(
                (&current, edit.expected, edit.selection),
                (None, None, None)
            ) {
                continue;
            }
            check_boundary(&mut self.tx, id, edit, self.at).await?;
            self.transitions.push(self.hold.transition_for(
                edit.capability,
                current.map(|row| row.assignment(id, edit.capability)),
                now,
                edit.selection.map(|_| Uuid::new_v4().into()),
            )?);
        }
        if self.transitions.is_empty() {
            return Err(DeviceError::BindingChanged);
        }
        Ok(self)
    }
}

async fn check_boundary(
    tx: &mut Transaction<'_>,
    id: MachineId,
    edit: BindingEdit,
    at: i64,
) -> Result<(), DeviceError> {
    // A backwards clock after detach cannot give a new grant predecessor data.
    let query = Query::select()
        .expr(Func::max(Expr::col("until_ns")))
        .from(TABLE)
        .and_where(slot(id, edit.capability)?)
        .take();
    let last: Option<i64> = query_tx!(tx, query, query_scalar_with, fetch_one).map_err(database)?;
    if last.is_some_and(|end| end > at) {
        return Err(DeviceError::BindingChanged);
    }
    Ok(())
}

impl Staged {
    pub(super) async fn commit(mut self) -> Result<Vec<Transition>, DeviceError> {
        // Only the write survives cancellation. Do not release Host or
        // provider fences while a commit or rollback can still be in flight.
        tokio::spawn(async move {
            let transitions = std::mem::take(&mut self.transitions);
            let result = self.write(&transitions).await;
            if result.is_ok() {
                self.tx.commit().await.map_err(database)?;
            } else {
                self.tx.rollback().await.map_err(database)?;
            }
            drop(self.hold);
            result.map(|()| transitions)
        })
        .await
        .map_err(|error| {
            tracing::warn!(%error, "printer power edit interrupted");
            DeviceError::Unavailable
        })?
    }

    async fn write(&mut self, transitions: &[Transition]) -> Result<(), DeviceError> {
        for old in transitions.iter().filter_map(|change| change.closed) {
            let query = Query::update()
                .table(TABLE)
                .value("until_ns", self.at)
                .and_where(Expr::col("revision").eq(Uuid::from(old.revision)))
                .and_where(Expr::col("until_ns").is_null())
                .take();
            let changed = query_tx!(&mut self.tx, query, query_with, execute).map_err(database)?;
            if changed.rows_affected() != 1 {
                return Err(DeviceError::BindingChanged);
            }
        }
        for new in transitions.iter().filter_map(|change| change.opened) {
            let endpoint = new.endpoint;
            let query = Query::insert()
                .into_table(TABLE)
                .columns([
                    "revision",
                    "printer_id",
                    "connection_revision",
                    "capability",
                    "source_id",
                    "generation",
                    "device_id",
                    "channel_id",
                    "from_ns",
                    "device_name",
                ])
                .values_panic([
                    Uuid::from(new.revision).into(),
                    Uuid::from(machine(new.resource)?).into(),
                    self.connection.into(),
                    role(endpoint.channel.capability)?.into(),
                    Uuid::from(endpoint.source).into(),
                    Uuid::from(endpoint.generation).into(),
                    Uuid::from(endpoint.channel.device).into(),
                    Uuid::from(endpoint.channel.id).into(),
                    self.at.into(),
                    self.label.as_deref().into(),
                ])
                .take();
            query_tx!(&mut self.tx, query, query_with, execute).map_err(assignment_error)?;
        }
        Ok(())
    }
}
