use std::{
    num::NonZeroU32,
    sync::atomic::{AtomicBool, Ordering},
};

use prism3d_contracts::observations::{
    measurements_v1::{HistoryGrant, ReadError, ResourceOwner, TimeRange, WriteError, bind_reader},
    printer_v1::{Graph, Reply},
};
use sea_query::{Expr, ExprTrait, Query};
use tokio::sync::broadcast::error::TryRecvError;

use super::*;
use crate::{
    database::query_pool,
    printers::history::tests::{printer, status},
    test_database::Database,
};

#[derive(Default)]
struct Unavailable(AtomicBool);

impl PrinterGraphs for Unavailable {
    fn observe(&self, _: Input) -> Reply<'_, bool, WriteError> {
        Box::pin(async { Err(WriteError::Unavailable) })
    }

    fn retire(&self, _: BindingScope, _: DateTime<Utc>) -> Reply<'_, (), WriteError> {
        Box::pin(async {
            if self.0.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(WriteError::Unavailable)
            }
        })
    }

    fn graph<'a>(
        &'a self,
        _: &'a HistoryGrant,
        _: TimeRange,
        _: NonZeroU32,
    ) -> Reply<'a, Graph, ReadError> {
        Box::pin(async { Err(ReadError::Unavailable) })
    }
}

#[tokio::test]
async fn the_first_binding_during_an_empty_read_is_not_a_printer_removal() {
    use crate::printers::history::Range;

    let db = Database::new().await;
    let p = printer(&db.pool).await;
    let history = History::bound(
        bind_reader(ResourceOwner::Machines).0,
        Arc::new(Unavailable::default()),
    );
    let (view, read) = history
        .panel(&db.pool, p.id, p.revision, "bed", Range::Day)
        .await
        .unwrap();
    assert_eq!(read, None);
    assert_eq!(view.stats, None);
    assert!(view.points.is_empty());
    let poll = status(Some("printing"), None, 204.0);
    history
        .observed()
        .unwrap()
        .submit(&db.pool, &p, Poll::new(&poll, Utc::now()))
        .await;
    let bed = bindings::resolve(&db.pool, p.id, p.revision, "bed")
        .await
        .unwrap()
        .unwrap();
    assert!(
        history
            .still_bound(&db.pool, p.id, p.revision, "bed", read)
            .await
            .unwrap()
    );
    assert!(
        !history
            .still_bound(&db.pool, p.id, p.revision, "Left", Some(bed))
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn a_failed_handoff_stays_pending_across_restart_until_acknowledged() {
    let db = Database::new().await;
    let p = printer(&db.pool).await;
    let port = Arc::new(Unavailable::default());
    let bind = || History::bound(bind_reader(ResourceOwner::Machines).0, port.clone());
    let history = bind();
    let owner = history.observed().unwrap();
    let mut notices = owner.subscribe();
    let poll = status(Some("printing"), None, 204.0);
    owner
        .submit(&db.pool, &p, Poll::new(&poll, Utc::now()))
        .await;
    let saved = bindings::resolve(&db.pool, p.id, p.revision, "bed")
        .await
        .unwrap()
        .unwrap();
    let delete = Query::delete()
        .from_table("printers")
        .and_where(Expr::col("id").eq(p.id))
        .take();
    query_pool!(&db.pool, delete, query_with, execute).unwrap();
    owner
        .submit(&db.pool, &p, Poll::new(&poll, Utc::now()))
        .await;
    assert_eq!(notices.try_recv(), Err(TryRecvError::Empty));
    owner.retire(&db.pool).await.unwrap();
    let pending = bindings::stale(&db.pool).await.unwrap();
    assert_eq!(pending.len(), 3);
    assert!(pending.contains(&saved));
    drop(history);
    port.0.store(true, Ordering::SeqCst);
    bind().observed().unwrap().retire(&db.pool).await.unwrap();
    assert_eq!(bindings::stale(&db.pool).await.unwrap(), []);
}
