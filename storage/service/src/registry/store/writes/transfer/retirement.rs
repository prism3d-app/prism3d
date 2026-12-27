use prism3d_contracts::storage::objects_v1::ReleaseId;
use sea_query::UpdateStatement;

use super::{
    Disposition, Expr, ExprTrait, PostgresQueryBuilder, Query, Reclaim, SqliteQueryBuilder,
    SqlxBinder, State, StorageError, Store, TRANSFERS, Transfer, TransferRequest, Uuid, WRITES,
    Write, matches_intent, uncertain, verified,
};
use crate::registry::TierRetirement;

impl Transfer {
    // The switch and final release serialize on the publication. Require
    // the same outcome at admission, before unlink and when crediting.
    fn required_binding(&self, part: TierRetirement) -> (Option<Uuid>, Option<ReleaseId>) {
        let switched = Some(self.copy.object_id);
        match part {
            TierRetirement::Source => (switched, None),
            TierRetirement::Backing(id) => (switched, Some(id)),
            TierRetirement::UnswitchedSource(id) | TierRetirement::Candidate(id) => {
                (None, Some(id))
            }
        }
    }

    pub(in crate::registry) fn retiring(
        &self,
        part: TierRetirement,
    ) -> Result<(&Write, Reclaim), StorageError> {
        let (backing, release) = self.required_binding(part);
        if self.source.backing_object_id != backing
            || release.is_some_and(|id| self.source.release_id != Some(id.into()))
        {
            return Err(StorageError::Conflict);
        }
        // A reservation, unresolved stage or staged write has no verified
        // transfer receipt. Do not infer completion or refund either charge.
        if self.source.reclaim != Reclaim::Retained
            || self.copy.disposition != Disposition::Pending
            || self.copy.state != State::Verified
        {
            return Err(StorageError::Uncertain);
        }
        if part.is_source() {
            return Ok((&self.source, self.source_reclaim));
        }
        if self.source_reclaim != Reclaim::Removed {
            return Err(StorageError::Conflict);
        }
        Ok((&self.copy, self.backing_reclaim))
    }

    // A policy may change after a switch. The immutable transfer, both
    // writes, authoritative binding and any required release may not.
    fn transition(
        &self,
        request: TransferRequest,
        part: TierRetirement,
        next: Reclaim,
    ) -> Result<UpdateStatement, StorageError> {
        let (binding, release) = self.required_binding(part);
        let mut source = Query::select();
        source
            .column("object_id")
            .from(WRITES)
            .and_where(verified(&self.source))
            .and_where(Disposition::Published.predicate())
            .and_where(match binding {
                Some(id) => Expr::col("backing_object_id").eq(id),
                None => Expr::col("backing_object_id").is_null(),
            })
            .and_where(Expr::col("reclaim").eq(Reclaim::Retained as i16));
        if let Some(id) = release {
            source.and_where(Expr::col("release_id").eq(Uuid::from(id)));
        }
        let column = if part.is_source() {
            "source_reclaim"
        } else {
            "backing_reclaim"
        };
        let backing = Query::select()
            .column("object_id")
            .from(WRITES)
            .and_where(verified(&self.copy))
            .and_where(Disposition::Pending.predicate())
            .take();
        Ok(Query::update()
            .table(TRANSFERS)
            .value(column, next as i16)
            .and_where(matches_intent(self.source.owner_id.into(), request)?)
            .and_where(Expr::col("source_location_id").eq(self.source.location_id))
            .and_where(Expr::col("source_reclaim").eq(self.source_reclaim as i16))
            .and_where(Expr::col("backing_reclaim").eq(self.backing_reclaim as i16))
            .and_where(Expr::exists(source))
            .and_where(Expr::exists(backing))
            .take())
    }
}

impl Store {
    pub(in crate::registry) async fn begin_retirement(
        &self,
        transfer: &mut Transfer,
        request: TransferRequest,
        part: TierRetirement,
    ) -> Result<(), StorageError> {
        let mut update = transfer.transition(request, part, Reclaim::Removing)?;
        let (write, _) = transfer.retiring(part)?;
        update.and_where(crate::registry::store::snapshots::unpinned(write.object_id));
        with_pool!(self, update, |pool, sql, args| {
            let result = sqlx::query_with(sql, args)
                .execute(pool)
                .await
                .map_err(uncertain)?;
            if result.rows_affected() != 1 {
                return Err(StorageError::Uncertain);
            }
        });
        if part.is_source() {
            transfer.source_reclaim = Reclaim::Removing;
        } else {
            transfer.backing_reclaim = Reclaim::Removing;
        }
        Ok(())
    }

    pub(in crate::registry) async fn finish_retirement(
        &self,
        transfer: &Transfer,
        request: TransferRequest,
        part: TierRetirement,
    ) -> Result<(), StorageError> {
        let update = transfer.transition(request, part, Reclaim::Removed)?;
        self.credit_removal(transfer.retiring(part)?.0, update)
            .await
    }
}
