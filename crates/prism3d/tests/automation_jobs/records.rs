//! Synthetic Machines records shared by the feed and release tests.

use chrono::DateTime;
use printer_service::database::{Pool, query_pool};
use prism3d_contracts::machines::automation_jobs_v1::History;
use sea_query::Query;
use uuid::Uuid;

pub const MACHINE: Uuid = Uuid::from_u128(1);
pub const BINDING: Uuid = Uuid::from_u128(2);

pub async fn setup(pool: &Pool) -> History {
    let printer = Query::insert()
        .into_table("printers")
        .columns([
            "id",
            "name",
            "connection_revision",
            "address",
            "access_token",
        ])
        .values_panic([
            MACHINE.into(),
            "Printer".into(),
            BINDING.into(),
            "invalid.test".into(),
            "fixture".into(),
        ])
        .take();
    query_pool!(pool, printer, query_with, execute).unwrap();
    // Record the independent fixture expectation once, not on reopen.
    let history = Query::select()
        .columns(["source", "generation"])
        .from("machines_print_stream")
        .take();
    let (source, generation): (Uuid, Uuid) =
        query_pool!(pool, history, query_as_with, fetch_one).unwrap();
    History {
        source: source.into(),
        generation: generation.into(),
    }
}

pub async fn job(pool: &Pool, id: u128, machine: Uuid, binding: Uuid) {
    let job = Query::insert()
        .into_table("jobs")
        .columns([
            "id",
            "observed_printer_id",
            "observed_binding",
            "ended_at",
            "name",
        ])
        .values_panic([
            Uuid::from_u128(id).into(),
            machine.into(),
            binding.into(),
            DateTime::UNIX_EPOCH.into(),
            "private.gcode".into(),
        ])
        .take();
    query_pool!(pool, job, query_with, execute).unwrap();
}

pub async fn event(pool: &Pool, id: u128, kind: &str, seconds: i64) {
    let event = Query::insert()
        .into_table("job_events")
        .columns(["id", "job_id", "kind", "occurred_at"])
        .values_panic([
            Uuid::new_v4().into(),
            Uuid::from_u128(id).into(),
            kind.into(),
            DateTime::from_timestamp(seconds, 0).unwrap().into(),
        ])
        .take();
    query_pool!(pool, event, query_with, execute).unwrap();
}
