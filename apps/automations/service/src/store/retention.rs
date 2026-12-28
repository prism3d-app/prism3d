//! The current revision owns deduplication. Recent runs and unresolved
//! actions independently pin historical evidence, not execution authority.

use prism3d_contracts::automations_v1::{
    ActionId, Error, Fact, OutcomeOfDelivery, Problem, Revision, RuleId, Run, Trigger,
};
use sea_query::{
    DeleteStatement, Expr, ExprTrait, InsertStatement, Order, Query, QueryBuilder, UpdateStatement,
};
use sea_query_sqlx::{SqlxBinder, SqlxValues};
use uuid::Uuid;

use super::{ACTIONS, Failure, Journal, Pool, RECEIPTS, REVISIONS, State, Store, start};

// Allow one explanation window's worth of unresolved attempts per rule,
// including attempts from earlier enablements. Never recycle those slots
// on an edit. A record feed can redeliver arbitrarily old IDs; admit up to
// a Host ledger's worth per revision rather than forgetting the oldest.
const PENDING: i64 = 64;
// Preserve the original workshop ceiling across deletions. Per-rule
// admission alone cannot see attempts pinned by retired identities.
const WORKSHOP_PENDING: u64 = (super::MAX_RULES * PENDING).unsigned_abs();
const RECORDS: i64 = 32_768;

impl Store {
    // The same rule token must still match when committing the page. A
    // competing writer cannot spend the last slot between check and commit.
    pub(crate) async fn check_attempt_budget(&self, id: RuleId) -> Result<(), Failure> {
        let query = Query::select()
            .expr(Expr::col("action").count())
            .from(ACTIONS)
            .and_where(Expr::col("rule").eq(id.0))
            .and_where(Expr::col("pending_revision").is_not_null())
            .take();
        self.check_budget(query, PENDING).await
    }

    pub(crate) async fn check_record_budget(&self, revision: Revision) -> Result<(), Failure> {
        let query = Query::select()
            .expr(Expr::col("fact").count())
            .from(RECEIPTS)
            .and_where(Expr::col("revision").eq(revision.0))
            .take();
        self.check_budget(query, RECORDS).await
    }

    async fn check_budget(
        &self,
        query: sea_query::SelectStatement,
        limit: i64,
    ) -> Result<(), Failure> {
        let (used,): (i64,) = backend!(&self.pool, |db, dialect| {
            let mut conn = db.acquire().await?;
            fetch!(conn, dialect, query, fetch_one)
        });
        if used >= limit {
            return Err(Error::Dependency(Problem::JournalFull).into());
        }
        Ok(())
    }

    pub(crate) async fn pending(
        &self,
        after: Option<ActionId>,
        limit: u64,
    ) -> Result<Vec<(RuleId, Run)>, Failure> {
        let mut query = Query::select();
        query
            .columns(["action", "rule", "pending_revision", "document"])
            .from(ACTIONS)
            .and_where(Expr::col("pending_revision").is_not_null())
            .order_by("action", Order::Asc)
            .limit(limit);
        if let Some(after) = after {
            query.and_where(Expr::col("action").gt(after.0));
        }
        let records: Vec<(Uuid, Uuid, Uuid, String)> = backend!(&self.pool, |db, dialect| {
            let mut tx = db.begin_with(self.pool.reader()).await?;
            let history = fetch!(tx, dialect, start::lineage(), fetch_one);
            self.verify(history)?;
            fetch!(tx, dialect, query, fetch_all)
        });
        records
            .into_iter()
            .map(|(action, rule, revision, document)| {
                let run: Run = serde_json::from_str(&document)?;
                let delivery = run.delivery.ok_or(Error::Store)?;
                if delivery.action.0 != action
                    || run.revision.0 != revision
                    || delivery.outcome != OutcomeOfDelivery::Uncertain
                {
                    return Err(Error::Store.into());
                }
                Ok((RuleId(rule), run))
            })
            .collect()
    }
}

pub(super) enum Write {
    Insert(InsertStatement),
    Reserve(InsertStatement),
    Finish(UpdateStatement),
    Unlink(UpdateStatement),
    Prune(DeleteStatement),
}

impl SqlxBinder for Write {
    fn build_sqlx<T: QueryBuilder>(&self, builder: T) -> (String, SqlxValues) {
        match self {
            Self::Insert(q) | Self::Reserve(q) => q.build_sqlx(builder),
            Self::Finish(q) | Self::Unlink(q) => q.build_sqlx(builder),
            Self::Prune(q) => q.build_sqlx(builder),
        }
    }
}

impl Write {
    pub(super) fn check(&self, rows: u64) -> Result<(), Error> {
        if matches!(self, Self::Reserve(_)) && rows != 1 {
            return Err(Problem::JournalFull.into());
        }
        // Never upsert a result over an absent or already settled marker.
        if matches!(self, Self::Finish(_)) && rows != 1 {
            return Err(Error::Store);
        }
        Ok(())
    }
}

pub(super) fn writes(
    row: &super::Row,
    facts: &[Fact],
    entry: Journal,
) -> Result<Vec<Write>, Failure> {
    let state = &row.state;
    let mut changes = record_inputs(state, facts);
    match entry {
        Journal::Revision(previous) => {
            changes.push(Write::Insert(revision(state, previous)?));
            if previous.is_some() {
                changes.push(Write::Prune(retired_receipts(state)));
                changes.push(Write::Unlink(cut_links(state)));
                changes.push(Write::Prune(old_revisions(state)));
            }
        }
        Journal::Start(run) => changes.push(Write::Reserve(start(state, run)?)),
        Journal::Finish(run) => changes.push(Write::Finish(finish(state, run)?)),
        Journal::None => {}
    }
    if !facts.is_empty() || matches!(entry, Journal::Finish(_) | Journal::Revision(_)) {
        changes.push(Write::Prune(settled(state)));
    }
    if row.deleted {
        retire(&mut changes, state.status.id, entry);
    }
    Ok(changes)
}

fn record_inputs(state: &State, facts: &[Fact]) -> Vec<Write> {
    let Some(batch) = super::receipts(state.status.revision.0, facts) else {
        return Vec::new();
    };
    let mut changes = vec![Write::Insert(batch)];
    if matches!(state.status.rule.trigger, Trigger::Reading { .. }) {
        changes.push(Write::Prune(old_measurements(state)));
    }
    changes
}

fn revision(state: &State, previous: Option<Revision>) -> Result<InsertStatement, Failure> {
    let body = serde_json::to_string(&(
        state.status.rule,
        state.authority,
        state.enabled_at,
        state.checkpoint,
        state.condition,
    ))?;
    Ok(Query::insert()
        .into_table(REVISIONS)
        .columns(["revision", "rule", "previous", "document"])
        .values_panic([
            state.status.revision.0.into(),
            state.status.id.0.into(),
            previous.map(|rev| rev.0).into(),
            body.into(),
        ])
        .take())
}

fn start(state: &State, run: Run) -> Result<InsertStatement, Failure> {
    let action = run.delivery.ok_or(Error::Store)?.action;
    // This INSERT runs after the lineage writer lock. The last slot can
    // go to only one rule; a loser rolls back progress and sends nothing.
    let full = Query::select()
        .column("action")
        .from(ACTIONS)
        .and_where(Expr::col("pending_revision").is_not_null())
        .offset(WORKSHOP_PENDING - 1)
        .limit(1)
        .take();
    let values = Query::select()
        .expr(Expr::val(action.0))
        .expr(Expr::val(state.status.id.0))
        .expr(Expr::val(run.revision.0))
        .expr(Expr::val(serde_json::to_string(&run)?))
        .and_where(Expr::exists(full).not())
        .take();
    Ok(Query::insert()
        .into_table(ACTIONS)
        .columns(["action", "rule", "pending_revision", "document"])
        .select_from(values)
        .expect("one value per action column")
        .take())
}

fn finish(state: &State, run: Run) -> Result<UpdateStatement, Failure> {
    let delivery = run.delivery.ok_or(Error::Store)?;
    let pending = (delivery.outcome == OutcomeOfDelivery::Uncertain).then_some(run.revision.0);
    Ok(Query::update()
        .table(ACTIONS)
        .value("pending_revision", pending)
        .value("document", serde_json::to_string(&run)?)
        .and_where(Expr::col("action").eq(delivery.action.0))
        .and_where(Expr::col("rule").eq(state.status.id.0))
        .and_where(Expr::col("pending_revision").eq(run.revision.0))
        .take())
}

fn settled(state: &State) -> DeleteStatement {
    let visible = state
        .history
        .iter()
        .filter_map(|run| run.delivery.map(|d| d.action.0));
    Query::delete()
        .from_table(ACTIONS)
        .and_where(Expr::col("rule").eq(state.status.id.0))
        .and_where(Expr::col("pending_revision").is_null())
        .and_where(Expr::col("action").is_not_in(visible))
        .take()
}

// Observations assigns one position per identity for the life of the
// scoped history. The checkpoint excludes every earlier position. Keep
// explicit IDs for the most recent page as well. Never do this for jobs
// or sessions, which may be redelivered at *another* position.
fn old_measurements(state: &State) -> DeleteStatement {
    let recent = state
        .history
        .iter()
        .filter(|run| run.revision == state.status.revision)
        .map(|run| run.evaluation.fact.id.0);
    Query::delete()
        .from_table(RECEIPTS)
        .and_where(Expr::col("revision").eq(state.status.revision.0))
        .and_where(Expr::col("fact").is_not_in(recent))
        .take()
}

fn retired_receipts(state: &State) -> DeleteStatement {
    let retired = Query::select()
        .column("revision")
        .from(REVISIONS)
        .and_where(Expr::col("rule").eq(state.status.id.0))
        .and_where(Expr::col("revision").ne(state.status.revision.0))
        .take();
    Query::delete()
        .from_table(RECEIPTS)
        .and_where(Expr::col("revision").in_subquery(retired))
        .take()
}

fn obsolete(state: &State, column: &'static str) -> Expr {
    let pending = Query::select()
        .column("pending_revision")
        .from(ACTIONS)
        .and_where(Expr::col("rule").eq(state.status.id.0))
        .and_where(Expr::col("pending_revision").is_not_null())
        .take();
    let keep = std::iter::once(state.status.revision.0)
        .chain(state.history.iter().map(|run| run.revision.0));
    Expr::col("rule")
        .eq(state.status.id.0)
        .and(Expr::col(column).is_not_in(keep))
        .and(Expr::col(column).not_in_subquery(pending))
}

fn cut_links(state: &State) -> UpdateStatement {
    Query::update()
        .table(REVISIONS)
        .value("previous", None::<Uuid>)
        .and_where(obsolete(state, "previous"))
        .take()
}

fn old_revisions(state: &State) -> DeleteStatement {
    Query::delete()
        .from_table(REVISIONS)
        .and_where(obsolete(state, "revision"))
        .take()
}

fn retire(changes: &mut Vec<Write>, id: RuleId, entry: Journal) {
    if matches!(entry, Journal::Revision(_)) {
        let marker = Query::insert()
            .into_table(super::RETIRED)
            .columns(["id"])
            .values_panic([id.0.into()])
            .take();
        changes.push(Write::Insert(marker));
    }
    changes.extend(remove(id));
}

// Deletion has already retired the receipts, settled actions and display
// window. Keep only the FK parents of unresolved markers, including when
// the last one is later settled by the private receipt reconciler.
fn remove(id: RuleId) -> [Write; 3] {
    let pending = Query::select()
        .column("pending_revision")
        .from(ACTIONS)
        .and_where(Expr::col("rule").eq(id.0))
        .and_where(Expr::col("pending_revision").is_not_null())
        .take();
    let unlink = Query::update()
        .table(REVISIONS)
        .value("previous", None::<Uuid>)
        .and_where(Expr::col("rule").eq(id.0))
        .take();
    let prune = Query::delete()
        .from_table(REVISIONS)
        .and_where(Expr::col("rule").eq(id.0))
        .and_where(Expr::col("revision").not_in_subquery(pending.clone()))
        .take();
    let remove = Query::delete()
        .from_table(super::RULES)
        .and_where(Expr::col("id").eq(id.0))
        .and_where(Expr::exists(pending).not())
        .take();
    [
        Write::Unlink(unlink),
        Write::Prune(prune),
        Write::Prune(remove),
    ]
}
