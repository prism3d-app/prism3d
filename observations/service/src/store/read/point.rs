//! A detector lookup is not a graph read. Select before testing quality
//! or expiry so an older reading can never stand in for the latest one.

use chrono::{DateTime, Utc};
use prism3d_contracts::observations::measurements_v1::{AsOf, BindingScope, Cursor, ReplayError};
use sea_query::{Expr, ExprTrait, Order};

use super::{EVIDENCE, Failure, Record, Snapshot, Store, at, detector, replay_error};

#[derive(sqlx::FromRow)]
struct Sample {
    position: i64,
    #[sqlx(flatten)]
    record: Record,
}

impl Store {
    pub(crate) async fn as_of(
        &self,
        scope: BindingScope,
        checkpoint: Cursor,
        time: DateTime<Utc>,
    ) -> Result<AsOf, ReplayError> {
        let mut window = self.window(scope);
        window.resume_after(Some(checkpoint))?;
        let snapshot = self
            .replay_snapshot(
                super::super::totals(scope.series),
                &detector(scope),
                Some(scope),
            )
            .await
            .map_err(replay_error)?
            .ok_or(ReplayError::Gap)?;
        window.tail = snapshot.tail.unsigned_abs();
        window.floor = snapshot.floor.unsigned_abs();
        window.resume_after(Some(checkpoint))?;
        let tail = Cursor {
            position: window.tail,
            ..checkpoint
        };
        let floor = snapshot.series_floor;
        let latest = snapshot.point(scope, time).await.map_err(replay_error)?;
        let latest = match latest {
            Some(row) if row.position <= floor => return Err(ReplayError::Expired),
            Some(row) => Some(row.record.decode(scope.series).ok_or(ReplayError::Gap)?),
            None => None,
        };
        Ok(AsOf {
            tail,
            covered_from: scope.from,
            latest,
        })
    }
}

impl Snapshot {
    async fn point(
        self,
        scope: BindingScope,
        time: DateTime<Utc>,
    ) -> Result<Option<Sample>, Failure> {
        let timestamp = Expr::tuple([Expr::col("observed_seconds"), Expr::col("nanos")]);
        let query = detector(scope)
            .column("position")
            .columns(EVIDENCE)
            .and_where(timestamp.lte(at(time)))
            .order_by("observed_seconds", Order::Desc)
            .order_by("nanos", Order::Desc)
            .order_by("position", Order::Desc)
            .limit(1)
            .take();
        with_backend!(self.tx, |mut tx, builder| {
            let sample = fetch!(tx, builder, query, fetch_optional);
            tx.commit().await?;
            Ok(sample)
        })
    }
}
