use prism3d_contracts::snapshots_v1::Module;
use prism3d_snapshots::{Config, Database, Participant, Schema};

use crate::{HostPool, POSTGRES_MIGRATOR, SQLITE_MIGRATOR};

pub(super) fn participant(pool: &HostPool, config: Config) -> Participant {
    let db = match pool {
        HostPool::Sqlite(db) => Database::sqlite(db, &SQLITE_MIGRATOR),
        HostPool::Postgres(db) => Database::postgres(db, &POSTGRES_MIGRATOR),
    };
    db.without_rows(TRANSIENT_TABLES).participant(
        config,
        Schema {
            module: Module::Host,
            tables: TABLES,
            sequences: &[],
            inventory: None,
        },
    )
}

const TRANSIENT_TABLES: &[&str] = &[
    "browser_sessions",
    "browser_pairings",
    "browser_pairing_limits",
    "hosted_approval_outcomes",
    "hosted_link_cutoffs",
];

const TABLES: &[&str] = &[
    "_sqlx_migrations",
    "workshop_initialization",
    "login_attempts",
    "profiles",
    "profile_sign_ins",
    "hosted_identity_links",
    "hosted_approval_outcomes",
    "hosted_link_cutoffs",
    "passkeys",
    "browser_sessions",
    "browser_pairings",
    "browser_pairing_limits",
    "join_codes",
    "ai_providers",
    "ai_settings_key_check",
    "ai_model_choices",
    "ai_chatgpt_sign_ins",
    "ai_chatgpt_host",
    "home_assistant_connection",
    "release_updates",
    "installation_snapshots",
    "notification_destinations",
    "notification_ledger",
    "notification_receipts",
    "saved_stores",
];
