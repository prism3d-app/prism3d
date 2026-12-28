//! One admission order, even for two submissions with the same timestamp.
//! All callers hold the single writer gate through their local transaction.

use sea_query::{Expr, ExprTrait, Query, UpdateStatement};

use super::{JOBS, JobId, PlateId, Record, Store};
use crate::{
    Error,
    model::{Job, State},
};

// Limit waiting work separately from the bytes kept after completion.
const QUEUE: i64 = 32;
// Charge owner metadata and known bytes. Storage reserves physical blocks
// for each generated file once the engine can declare its exact length.
const BYTES: i64 = 4 * 1024 * 1024 * 1024;
// In addition to bounded result metadata, allow room for state and expiry.
const STATUS_GROWTH: u64 = 128 * 1024;

pub(super) fn charge(job: &Job, document: usize) -> Result<(i64, i64), Error> {
    let mut retained = u64::try_from(document).or(Err(Error::Space))?;
    let mut pending = 0;
    for plate in &job.plates {
        if matches!(plate.state, State::Superseded | State::SliceAgain) {
            continue;
        }
        retained = retained.saturating_add(plate.input_bytes);
        let extra = match &plate.state {
            State::Waiting | State::Running(_) => {
                pending += 1;
                STATUS_GROWTH
            }
            State::Sliced(file) => file.size,
            State::Cancelled
            | State::Failed(_)
            | State::Edited
            | State::Superseded
            | State::SliceAgain => 0,
        };
        retained = retained.saturating_add(extra);
    }
    Ok((pending, i64::try_from(retained).or(Err(Error::Space))?))
}

pub(super) fn update(record: &Record) -> Result<UpdateStatement, Error> {
    let job = &record.job;
    let document = serde_json::to_string(record)?;
    let (pending, retained) = charge(job, document.len())?;
    Ok(Query::update()
        .table(JOBS)
        .value("document", document)
        .value("expires", job.expires.map(|t| t.timestamp_micros()))
        .value("pending", pending)
        .value("retained", retained)
        .and_where(Expr::col("id").eq(job.request.id.0))
        .take())
}

impl Store {
    pub async fn retry(&self, record: &Record) -> Result<(), Error> {
        let (pending, retained) = charge(&record.job, serde_json::to_vec(record)?.len())?;
        self.admit(Some(record.job.request.id), pending, retained)
            .await?;
        self.update(record, None).await
    }

    pub(super) async fn admit(
        &self,
        replacing: Option<JobId>,
        pending: i64,
        retained: i64,
    ) -> Result<i64, Error> {
        let mut query = Query::select();
        query
            .columns(["position", "pending", "retained"])
            .from(JOBS);
        if let Some(id) = replacing {
            query.and_where(Expr::col("id").ne(id.0));
        }
        let usage: Vec<(i64, i64, i64)> = backend!(self, |db, builder| {
            fetch!(db, builder, query, fetch_all)
        });
        check(usage, pending, retained)
    }

    // Only a successful publication displaces earlier results. Limit the
    // release to this submitter, logical file, printer selection and plate.
    // Different tools or settings on the same printer can replace a result.
    pub(super) async fn superseded(
        &self,
        record: &Record,
        plate: PlateId,
    ) -> Result<Vec<(JobId, UpdateStatement)>, Error> {
        let request = &record.job.request;
        let records = self.list(Some((record.owner, request.source))).await?;
        let mut older = Vec::new();
        for mut row in records
            .into_iter()
            .take_while(|row| row.job.request.id != request.id)
            .filter(|row| row.job.request.printer == request.printer)
        {
            let Ok(previous) = row.job.plate(plate) else {
                continue;
            };
            if !previous.state.pending()
                && !matches!(previous.state, State::Superseded | State::SliceAgain)
            {
                previous.state = State::Superseded;
                older.push((row.job.request.id, update(&row)?));
            }
        }
        Ok(older)
    }
}

fn check(usage: Vec<(i64, i64, i64)>, mut pending: i64, mut retained: i64) -> Result<i64, Error> {
    let mut position = 0_i64;
    for (ordinal, waiting, bytes) in usage {
        position = std::cmp::max(position, ordinal);
        pending = pending.saturating_add(waiting);
        retained = retained.saturating_add(bytes);
    }
    if pending > QUEUE {
        return Err(Error::Busy);
    }
    if retained > BYTES {
        return Err(Error::Space);
    }
    position.checked_add(1).ok_or(Error::Space)
}
