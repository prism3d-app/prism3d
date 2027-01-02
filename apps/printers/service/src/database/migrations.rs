//! Verify the database belongs to Machines before applying its migration.

use sqlx::migrate::{MigrateError, Migrator};

use super::Pool;

#[cfg(test)]
#[path = "migrations/calendar_tests.rs"]
mod calendar_tests;

#[cfg(test)]
#[path = "migrations/job_alerts_tests.rs"]
mod job_alerts_tests;

#[cfg(test)]
#[path = "migrations/part_catalog_tests.rs"]
mod part_catalog_tests;

#[cfg(test)]
#[path = "migrations/supplies_tests.rs"]
mod supplies_tests;

pub(super) static POSTGRES: Migrator = sqlx::migrate!("./migrations/postgres");
pub(super) static SQLITE: Migrator = sqlx::migrate!("./migrations/sqlite");

// Migrations admit both tables and views. Only the tables belong in an
// image inventory; keep the two engine-specific lists in step here.
const VIEWS: &[&str] = &[
    "prusa_fallback_due",
    "prusa_local_matches",
    "prusa_poll_due",
    "recorded_prints",
];

// An installation can reach migration 0023 with these names. Snapshots use
// only the current tables, so do not add the old names to the image inventory.
const COUNTED_STOCK_BEFORE_RENAME: &[&str] = &[
    "printer_part_movements",
    "printer_part_order_lines",
    "printer_part_orders",
    "printer_parts",
];

macro_rules! common_tables {
    ($($name:literal,)*) => {
        pub(super) const POSTGRES_TABLES: &[&str] = &[$($name,)* "printer_change_tail"];
        pub(super) const SQLITE_TABLES: &[&str] =
            &[$($name,)* "jobs_print_qualification", "printers_normalizing"];
    };
}

common_tables! {
    "_sqlx_migrations",
    "ai_settings_key_check",
    "ams_drying_runs",
    "ams_drying_spots",
    "job_alert_outbox",
    "job_alert_policy",
    "job_events",
    "job_usage",
    "job_usage_evidence",
    "jobs",
    "machine_job_changes",
    "machine_job_streams",
    "machine_material_changes",
    "machine_material_stream",
    "machine_profile_preferences",
    "machines_print_stream",
    "machines_usage_changes",
    "machines_usage_stream",
    "overlay_tokens",
    "plate_references",
    "power_alert_outbox",
    "power_alert_policy",
    "print_recording_policy",
    "printer_change_outbox",
    "printer_history_bindings",
    "printer_hours_jobs",
    "printer_hours_snapshots",
    "printer_individual_part_moves",
    "printer_individual_parts",
    "printer_maintenance",
    "printer_maintenance_recommendations",
    "printer_maintenance_tasks",
    "printer_part_print_wear",
    "printer_positions",
    "printer_power_assignments",
    "printer_power_bindings",
    "printer_supplies",
    "printer_supply_movements",
    "printer_supply_order_lines",
    "printer_supply_orders",
    "printers",
    "prusa_accounts",
    "prusa_clients",
    "prusa_printers",
    "prusa_sign_ins",
    "readings",
    "timelapse_frames",
    "timelapse_media",
    "timelapse_renders",
    "timelapse_storage",
    "timelapses",
}

#[derive(Debug, thiserror::Error)]
pub enum MigrationError {
    #[error("could not inspect the Machines database")]
    Inspect(#[from] sqlx::Error),
    #[error("Machines requires a dedicated database")]
    SharedDatabase,
    #[error("the Machines SQLite database did not enter WAL mode")]
    JournalMode,
    #[error("could not apply the Machines migration history")]
    Apply(#[from] MigrateError),
}

impl Pool {
    /// Apply the selected history only after verifying owner isolation.
    pub async fn migrate(&self) -> Result<(), MigrationError> {
        match self {
            Self::Postgres(pool) => {
                let mut connection = pool.acquire().await?;
                // Never return a failed SQLx migration's advisory lock.
                connection.close_on_drop();
                // ast-grep-ignore: owner-handwritten-query
                let public: bool = sqlx::query_scalar("select current_schema() = 'public'")
                    .fetch_one(&mut *connection)
                    .await?;
                // ast-grep-ignore: owner-handwritten-query
                let names: Vec<(String, String)> = sqlx::query_as(
                    "select n.nspname::text, c.relname::text
                     from pg_catalog.pg_class c
                     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                     where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
                       and n.nspname not in ('pg_catalog', 'information_schema')
                       and not starts_with(n.nspname, 'pg_temp_')",
                )
                .fetch_all(&mut *connection)
                .await?;
                if !public
                    || names.iter().any(|(schema, name)| {
                        schema != "public" || !admitted(name, POSTGRES_TABLES)
                    })
                {
                    return Err(MigrationError::SharedDatabase);
                }
                POSTGRES.run(&mut *connection).await?;
            }
            Self::Sqlite(pool) => {
                let mut connection = pool.acquire().await?;
                // Inspect before changing the journal mode on an existing file.
                // ast-grep-ignore: owner-handwritten-query
                let names: Vec<String> = sqlx::query_scalar(
                    "select name from sqlite_schema where type in ('table', 'view')
                     and name not in ('sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4')",
                )
                .fetch_all(&mut *connection)
                .await?;
                if names.iter().any(|name| !admitted(name, SQLITE_TABLES)) {
                    return Err(MigrationError::SharedDatabase);
                }
                // ast-grep-ignore: owner-handwritten-query
                let mode: String = sqlx::query_scalar("pragma journal_mode = wal")
                    .fetch_one(&mut *connection)
                    .await?;
                if mode != "wal" {
                    return Err(MigrationError::JournalMode);
                }
                SQLITE.run(&mut *connection).await?;
            }
        }
        Ok(())
    }
}

fn admitted(name: &str, tables: &[&str]) -> bool {
    tables.contains(&name) || VIEWS.contains(&name) || COUNTED_STOCK_BEFORE_RENAME.contains(&name)
}
