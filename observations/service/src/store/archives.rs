//! Immutable publication intents. Storage I/O never holds an owner transaction.

mod expiry;

use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Utc};
use prism3d_contracts::{snapshots_v1::SnapshotError, storage::objects_v1::ObjectRef};
use prism3d_snapshots::View;
use sea_query::{Expr, ExprTrait, OnConflict, Order, Query, SelectStatement};
use uuid::Uuid;

use super::{ARCHIVES, Mode, Store, Transaction};
use crate::{
    GraphBinding,
    archive::{ArchiveError, ChunkKey, Plan, Prepared, Published, Session},
};

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    kind: String,
    session_id: Uuid,
    version: i32,
    plan: String,
    attempts: String,
    objects: Option<String>,
    expired: bool,
    expires_seconds: Option<i64>,
    expires_nanos: Option<i32>,
    release_confirmed: bool,
}

fn rows() -> SelectStatement {
    Query::select()
        .columns([
            "id",
            "kind",
            "session_id",
            "version",
            "plan",
            "attempts",
            "objects",
            "expired",
            "expires_seconds",
            "expires_nanos",
            "release_confirmed",
        ])
        .from(ARCHIVES)
        .take()
}

fn deadline(at: Option<DateTime<Utc>>) -> Result<(Option<i64>, Option<i32>), ArchiveError> {
    Ok(match at {
        Some(at) => (
            Some(at.timestamp()),
            Some(at.timestamp_subsec_nanos().try_into()?),
        ),
        None => (None, None),
    })
}

impl Row {
    fn plan(&self) -> Result<Plan, ArchiveError> {
        let plan: Plan = serde_json::from_str(&self.plan)?;
        if self.version != 1
            || plan.check()? != self.id
            || plan.session.identity() != (self.kind.as_str(), self.session_id)
            || deadline(plan.expires_at)? != (self.expires_seconds, self.expires_nanos)
        {
            return Err(ArchiveError::Invalid);
        }
        Ok(plan)
    }

    fn prepared(&self) -> Result<Prepared, ArchiveError> {
        let plan = self.plan()?;
        let attempts: BTreeMap<u32, u32> = serde_json::from_str(&self.attempts)?;
        for (&index, &generation) in &attempts {
            if usize::try_from(index)? >= plan.frames.len() || generation == 0 {
                return Err(ArchiveError::Invalid);
            }
        }
        Ok(Prepared { plan, attempts })
    }

    fn publication(&self) -> Result<Published, ArchiveError> {
        self.with_plan(self.plan()?)
    }

    fn with_plan(&self, plan: Plan) -> Result<Published, ArchiveError> {
        let text = self.objects.as_deref().ok_or(ArchiveError::Pending)?;
        let ids: Vec<Uuid> = serde_json::from_str(text)?;
        let mut seen = HashSet::new();
        if ids.len() != plan.frames.len() || ids.iter().any(|id| id.is_nil() || !seen.insert(*id)) {
            return Err(ArchiveError::Invalid);
        }
        let objects = ids
            .into_iter()
            .zip(&plan.frames)
            .map(|(id, frame)| ObjectRef {
                object: id.into(),
                content: frame.content,
            })
            .collect();
        Ok(Published { plan, objects })
    }
}

async fn find(tx: &mut Transaction, id: Uuid) -> Result<Row, ArchiveError> {
    let query = rows().and_where(Expr::col("id").eq(id)).take();
    let row: Option<Row> = with_backend!(tx, |conn, builder| {
        fetch!(*conn, builder, query, fetch_optional)
    });
    row.ok_or(ArchiveError::Conflict)
}

impl Store {
    async fn session_row(&self, session: Session) -> Result<Option<Row>, ArchiveError> {
        let (kind, id) = session.identity();
        let query = rows()
            .and_where(Expr::col("kind").eq(kind))
            .and_where(Expr::col("session_id").eq(id))
            .take();
        let mut tx = self.begin(Mode::Read).await?;
        let row: Option<Row> = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_optional)
        });
        tx.commit().await?;
        Ok(row)
    }

    // Keep tombstones in the lookup. Only scoped_publication may distinguish
    // expired from missing after checking the full record and exact channel.
    pub(crate) async fn archive_id(&self, session: Session) -> Result<Option<Uuid>, ArchiveError> {
        Ok(self.session_row(session).await?.map(|row| row.id))
    }

    pub(crate) async fn selection(&self, session: Session) -> Result<Option<Plan>, ArchiveError> {
        let Some(row) = self.session_row(session).await? else {
            return Ok(None);
        };
        let plan = row.plan()?;
        if plan.session != session {
            return Err(ArchiveError::Conflict);
        }
        if row.expired {
            return Err(ArchiveError::Expired);
        }
        Ok(Some(plan))
    }

    pub(crate) async fn prepare_archive(&self, plan: &Plan) -> Result<(), ArchiveError> {
        let id = plan.check()?;
        let (kind, session) = plan.session.identity();
        let (seconds, nanos) = deadline(plan.expires_at)?;
        let insert = Query::insert()
            .into_table(ARCHIVES)
            .columns([
                "id",
                "kind",
                "session_id",
                "version",
                "plan",
                "expires_seconds",
                "expires_nanos",
            ])
            .values_panic([
                id.into(),
                kind.into(),
                session.into(),
                1.into(),
                serde_json::to_string(plan)?.into(),
                seconds.into(),
                nanos.into(),
            ])
            .on_conflict(OnConflict::new().do_nothing().to_owned())
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        with_backend!(&mut tx, |conn, builder| {
            execute!(*conn, builder, insert)
        });
        let saved = find(&mut tx, id).await?;
        if saved.expired || saved.plan()? != *plan {
            return Err(ArchiveError::Conflict);
        }
        tx.commit().await?;
        Ok(())
    }

    async fn archive(&self, id: Uuid) -> Result<Row, ArchiveError> {
        let mut tx = self.begin(Mode::Read).await?;
        let row = find(&mut tx, id).await?;
        tx.commit().await?;
        if row.expired {
            return Err(ArchiveError::Expired);
        }
        Ok(row)
    }

    pub(crate) async fn prepared(&self, id: Uuid) -> Result<Prepared, ArchiveError> {
        self.archive(id).await?.prepared()
    }

    pub(crate) async fn replace_attempt(
        &self,
        key: ChunkKey,
        mut attempts: BTreeMap<u32, u32>,
    ) -> Result<(), ArchiveError> {
        let previous = serde_json::to_string(&attempts)?;
        let generation = attempts.entry(key.ordinal).or_default();
        *generation = generation.checked_add(1).ok_or(ArchiveError::Invalid)?;
        let replace = Query::update()
            .table(ARCHIVES)
            .value("attempts", serde_json::to_string(&attempts)?)
            .and_where(Expr::col("id").eq(key.archive))
            .and_where(Expr::col("attempts").eq(previous))
            .and_where(Expr::col("objects").is_null())
            .and_where(Expr::col("expired").eq(false))
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        let changed = with_backend!(&mut tx, |conn, builder| {
            execute!(*conn, builder, replace)
        });
        if changed != 1 {
            return Err(ArchiveError::Conflict);
        }
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn discard_archive(&self, id: Uuid) -> Result<Prepared, ArchiveError> {
        let discard = Query::update()
            .table(ARCHIVES)
            .value("expired", true)
            .and_where(Expr::col("id").eq(id))
            .and_where(Expr::col("objects").is_null())
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        let changed = with_backend!(&mut tx, |conn, builder| {
            execute!(*conn, builder, discard)
        });
        if changed != 1 {
            return Err(ArchiveError::Conflict);
        }
        let saved = find(&mut tx, id).await?.prepared()?;
        tx.commit().await?;
        Ok(saved)
    }

    pub(crate) async fn published(&self, id: Uuid) -> Result<Published, ArchiveError> {
        self.archive(id).await?.publication()
    }

    // A cancelled unlink may already have dispatched COMMIT. Order admission
    // after that transaction even if its process-local hold has dropped.
    // SQLite takes BEGIN IMMEDIATE; PostgreSQL waits on the exact row.
    pub(crate) async fn transfer_publication(&self, id: Uuid) -> Result<Published, ArchiveError> {
        let mut tx = self.begin(Mode::Write).await?;
        let mut query = rows().and_where(Expr::col("id").eq(id)).take();
        if matches!(tx, Transaction::Postgres(_)) {
            query.lock_shared();
        }
        let row: Option<Row> = with_backend!(&mut tx, |conn, builder| {
            fetch!(*conn, builder, query, fetch_optional)
        });
        let row = row.ok_or(ArchiveError::Conflict)?;
        if row.expired {
            return Err(ArchiveError::Expired);
        }
        let published = row.publication()?;
        tx.commit().await?;
        Ok(published)
    }

    // Do not disclose pending or expired state by archive ID alone. Check
    // the exact session and channel even when the live link is already gone.
    pub(crate) async fn scoped_publication(
        &self,
        id: Uuid,
        session: Session,
        binding: GraphBinding,
    ) -> Result<Option<Published>, ArchiveError> {
        let Some(row) = self.session_row(session).await? else {
            return Ok(None);
        };
        if row.id != id {
            return Ok(None);
        }
        let plan = row.plan()?;
        if plan.session != session || !plan.frames.iter().any(|frame| frame.key.binding == binding)
        {
            return Ok(None);
        }
        if row.expired {
            return Err(ArchiveError::Expired);
        }
        row.with_plan(plan).map(Some)
    }

    pub(crate) async fn link_archive(
        &self,
        verified: &Published,
        attempts: &BTreeMap<u32, u32>,
    ) -> Result<(), ArchiveError> {
        let id = verified.plan.check()?;
        let ids: Vec<_> = verified
            .objects
            .iter()
            .map(|r| Uuid::from(r.object))
            .collect();
        let link = Query::update()
            .table(ARCHIVES)
            .value("objects", serde_json::to_string(&ids)?)
            .and_where(Expr::col("id").eq(id))
            .and_where(Expr::col("expired").eq(false))
            .and_where(Expr::col("attempts").eq(serde_json::to_string(attempts)?))
            .and_where(Expr::col("objects").is_null())
            .take();
        let mut tx = self.begin(Mode::Write).await?;
        with_backend!(&mut tx, |conn, builder| { execute!(*conn, builder, link) });
        let saved = find(&mut tx, id).await?;
        if saved.expired
            || saved.attempts != serde_json::to_string(attempts)?
            || saved.publication()? != *verified
        {
            return Err(ArchiveError::Conflict);
        }
        tx.commit().await?;
        Ok(())
    }
}

pub(super) async fn inventory(mut view: View<'_>) -> Result<Vec<ObjectRef>, SnapshotError> {
    // Keep only the required references, not every session's full metadata.
    // All pages use the same backup or repeatable-read export.
    const PAGE: u64 = 8;
    let mut objects = Vec::new();
    let mut seen = HashSet::new();
    let mut after: Option<Uuid> = None;
    loop {
        let mut query = rows();
        query
            .and_where(Expr::col("expired").eq(false))
            .and_where(Expr::col("objects").is_not_null())
            .order_by("id", Order::Asc)
            .limit(PAGE);
        if let Some(id) = after {
            query.and_where(Expr::col("id").gt(id));
        }
        let page = view.all::<Row>(query).await?;
        let Some(last) = page.last() else {
            return Ok(objects);
        };
        after = Some(last.id);
        for row in page {
            let publication = row.publication().map_err(|error| {
                tracing::warn!(%error, "invalid archive inventory");
                SnapshotError::Diverged
            })?;
            if publication.objects.iter().any(|r| !seen.insert(r.object)) {
                return Err(SnapshotError::Diverged);
            }
            objects.extend(publication.objects);
        }
    }
}
