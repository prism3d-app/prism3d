use std::{sync::Arc, time::Duration};

use futures::future::join_all;
use prism3d_contracts::host::{
    devices_v1::DeviceError,
    notifications_v1::{Destination, Error, Receipt},
};
use sea_query::{Expr, ExprTrait, Order, Query};
use uuid::Uuid;

use super::{
    Inputs,
    store::{self, OUTBOX},
};
use crate::{
    database::{Pool, query_pool, query_tx},
    printers::job_alerts::{Sender, worker::reconcile},
};

pub(super) async fn run(inputs: Inputs, sender: Arc<Sender>) {
    loop {
        match drain(&inputs, &sender).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, "could not process power alerts"),
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[derive(sqlx::FromRow)]
struct Pending {
    event_id: Uuid,
    destination_id: Uuid,
    revision: Uuid,
    printer_id: Uuid,
    policy_revision: Uuid,
    message: String,
    claimed: bool,
}

pub(super) async fn drain(inputs: &Inputs, sender: &Sender) -> sqlx::Result<bool> {
    let first = Query::select()
        .column("event_id")
        .from(OUTBOX)
        .order_by("queued_at", Order::Asc)
        .order_by("event_id", Order::Asc)
        .limit(1)
        .take();
    let rows = Query::select()
        .columns([
            "event_id",
            "destination_id",
            "revision",
            "printer_id",
            "policy_revision",
            "message",
            "claimed",
        ])
        .from(OUTBOX)
        .and_where(Expr::col("event_id").in_subquery(first))
        .take();
    let pending: Vec<Pending> = query_pool!(&inputs.pool, rows, query_as_with, fetch_all)?;
    let results = join_all(pending.iter().map(|row| row.process(inputs, sender))).await;
    let mut progressed = !results.is_empty();
    for result in results {
        progressed &= result?;
    }
    Ok(progressed)
}

impl Pending {
    fn identity(&self) -> Expr {
        Expr::col("event_id")
            .eq(self.event_id)
            .and(Expr::col("destination_id").eq(self.destination_id))
    }

    async fn process(&self, inputs: &Inputs, sender: &Sender) -> sqlx::Result<bool> {
        let destination = Destination {
            id: self.destination_id.into(),
            revision: self.revision.into(),
        };
        let Some(result) = reconcile(
            sender,
            self.event_id.into(),
            destination,
            &self.message,
            self.claimed,
            || self.claim(inputs),
        )
        .await?
        else {
            return Ok(true);
        };
        if result != Ok(Receipt::Delivered) {
            tracing::warn!(event = %self.event_id, destination = %self.destination_id, ?result, "power notification not confirmed");
        }
        if result == Err(Error::Unavailable) {
            return Ok(false);
        }
        self.retire(&inputs.pool, false).await?;
        Ok(true)
    }

    fn selected(&self, policy: &super::Policy) -> bool {
        policy.enabled && policy.revision == self.policy_revision
    }

    async fn claim(&self, inputs: &Inputs) -> sqlx::Result<bool> {
        let Some(policy) = store::policy(&inputs.pool, self.printer_id)
            .await?
            .filter(|policy| self.selected(policy))
        else {
            return self.withdraw(&inputs.pool).await;
        };
        let Some(meter) = store::meter(&inputs.pool, &policy).await? else {
            return self.withdraw(&inputs.pool).await;
        };
        let hold = match inputs.source.hold(meter.endpoint).await {
            Ok(hold) if Uuid::from(hold.target.revision) == policy.source_revision => hold,
            Ok(_) | Err(DeviceError::SourceChanged | DeviceError::BindingChanged) => {
                return self.withdraw(&inputs.pool).await;
            }
            Err(error) => return Err(store::device_error(error)),
        };
        // Lock order matches observation and edits: source, printer, policy,
        // outbox. The linearization point is this claim, not the slow send.
        let mut tx = inputs.pool.begin_read_committed().await?;
        let current = crate::power::store::meter(&mut tx, self.printer_id, policy.binding)
            .await
            .map_err(store::device_error)?;
        if current != Some(meter)
            || !store::locked(&mut tx, self.printer_id)
                .await?
                .is_some_and(|policy| self.selected(&policy))
        {
            tx.rollback().await?;
            return self.withdraw(&inputs.pool).await;
        }
        let claim = Query::update()
            .table(OUTBOX)
            .value("claimed", true)
            .and_where(self.identity())
            .and_where(Expr::col("claimed").eq(false))
            .take();
        let claimed = query_tx!(&mut tx, claim, query_with, execute)?.rows_affected() == 1;
        tx.commit().await?;
        drop(hold);
        Ok(claimed)
    }

    async fn withdraw(&self, pool: &Pool) -> sqlx::Result<bool> {
        self.retire(pool, true).await?;
        Ok(false)
    }

    async fn retire(&self, pool: &Pool, unsent_only: bool) -> sqlx::Result<()> {
        let mut query = Query::delete()
            .from_table(OUTBOX)
            .and_where(self.identity())
            .take();
        if unsent_only {
            query.and_where(Expr::col("claimed").eq(false));
        }
        query_pool!(pool, query, query_with, execute).map(drop)
    }
}
