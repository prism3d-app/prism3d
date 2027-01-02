"""Schema probes shared by the disposable Compose and Helm package checks."""

import re
from enum import StrEnum

from tools.packaging.checks import Findings, Problem

OWNER_TABLES = {
    "prism3d": {
        "profiles",
        "workshop_initialization",
        "browser_sessions",
        "browser_pairings",
        "browser_pairing_limits",
        "hosted_identity_links",
        "hosted_approval_outcomes",
        "hosted_link_cutoffs",
        "home_assistant_connection",
        "release_updates",
        "installation_snapshots",
        "notification_destinations",
        "notification_ledger",
        "notification_receipts",
        "saved_stores",
    },
    "machines": {
        "printers",
        "printer_history_bindings",
        "printer_hours_jobs",
        "printer_hours_snapshots",
        "printer_individual_part_moves",
        "printer_individual_parts",
        "printer_part_print_wear",
        "printer_maintenance",
        "printer_maintenance_recommendations",
        "printer_maintenance_tasks",
        "printer_power_assignments",
        "printer_supplies",
        "printer_supply_movements",
        "printer_supply_order_lines",
        "printer_supply_orders",
        "jobs",
        "job_alert_policy",
        "job_alert_outbox",
        "power_alert_policy",
        "power_alert_outbox",
        "machine_job_changes",
        "machine_job_streams",
        "recorded_prints",
        "machine_profile_preferences",
        "timelapse_storage",
        "timelapse_media",
    },
    "filament": {"places", "spools", "drying_entries", "drying_entry_spools"},
    "projects": {
        "projects",
        "discover_settings",
        "project_file_locks",
        "project_managed_storage",
        "project_managed_objects",
        "project_managed_releases",
        "project_notes",
        "project_tier_inputs",
        "project_tier_moves",
    },
    "production": {"submissions", "plate_requests"},
    "slicer": {"slice_jobs", "slice_plates", "slice_history", "slice_preferences", "slice_browser_engines"},
    "storage": {
        "storage_locations",
        "storage_writes",
        "storage_local_enrollments",
        "storage_installation",
        "storage_policies",
        "storage_policy_assignments",
        "storage_snapshot_sets",
        "storage_snapshot_pins",
        "storage_transfers",
    },
}
REMOVED = {
    "sign_in_policy",
    "workshop_admin_bootstrap",
    "production_submissions",
    "production_requests",
    "production_jobs",
    "production_bed_reviews",
    "production_start_authorizations",
    "_filament_migrations",
    "_project_migrations",
    "printer_part_movements",
    "printer_part_order_lines",
    "printer_part_orders",
    "printer_parts",
}
MIGRATION_COUNTS = {
    "prism3d": 11,
    "machines": 27,
    "filament": 7,
    "projects": 10,
    "production": 1,
    "slicer": 2,
    "storage": 17,
}
HISTORY = "_sqlx_migrations"
PROBED = ", ".join(f"'{name}'" for name in sorted(set().union(*OWNER_TABLES.values(), REMOVED, {HISTORY})))
SCHEMA_QUERY = f"""SELECT relname FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relname IN ({PROBED})
UNION ALL SELECT 'jobs.dispatch_review_id' WHERE EXISTS (
  SELECT FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'dispatch_review_id'
) ORDER BY 1"""
HISTORY_QUERY = "SELECT version, success, encode(checksum, 'hex') FROM _sqlx_migrations ORDER BY version"
SQLITE_SCHEMA_QUERY = f"""SELECT name FROM sqlite_schema
WHERE type IN ('table', 'view') AND name IN ({PROBED})
UNION ALL SELECT 'jobs.dispatch_review_id' WHERE EXISTS (
  SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'dispatch_review_id'
) ORDER BY 1"""
SQLITE_HISTORY_QUERY = """SELECT version, CASE success WHEN 1 THEN 't' ELSE 'f' END, lower(hex(checksum))
FROM _sqlx_migrations ORDER BY version"""


class Rule(StrEnum):
    SCHEMA = "wrong database schema"
    HISTORY = "the database must have its expected successful migration history"


def check_schema(owner: str, answer: str) -> list[Problem]:
    actual = set(answer.splitlines())
    expected = OWNER_TABLES[owner] | {HISTORY}
    missing = sorted(expected - actual)
    unexpected = sorted(actual - expected)
    return (
        [Problem(Rule.SCHEMA, f"{owner}: missing {missing}, unexpected {unexpected}")] if missing or unexpected else []
    )


def check_history(owner: str, answer: str) -> list[Problem]:
    found = Findings()
    count = MIGRATION_COUNTS[owner]
    pattern = r"\n".join(rf"{version}\|t\|[0-9a-f]{{96}}" for version in range(1, count + 1))
    found.expect(Rule.HISTORY, re.fullmatch(pattern, answer.strip()), owner)
    return found.problems
