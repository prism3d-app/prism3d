import sqlite3
import unittest
from contextlib import closing

from tools.packaging.checks import Problem
from tools.packaging.owner_schema import (
    HISTORY,
    OWNER_TABLES,
    SQLITE_SCHEMA_QUERY,
    Rule,
    check_history,
    check_schema,
)


class Schema(unittest.TestCase):
    def test_each_owner_keeps_its_own_tables_and_standard_history_name(self) -> None:
        for owner, tables in OWNER_TABLES.items():
            with self.subTest(owner=owner):
                self.assertEqual(check_schema(owner, "\n".join(tables | {HISTORY})), [])

    def test_a_missing_table_or_another_owners_table_is_an_error_even_without_old_history(self) -> None:
        self.assertEqual(
            check_schema("filament", "_sqlx_migrations\nplaces\nspools\nprofiles\n"),
            [
                Problem(
                    Rule.SCHEMA, "filament: missing ['drying_entries', 'drying_entry_spools'], unexpected ['profiles']"
                )
            ],
        )

    def test_obsolete_production_tables_and_the_dispatch_column_are_rejected(self) -> None:
        extra = {"production_submissions", "jobs.dispatch_review_id"}
        actual = "\n".join(OWNER_TABLES["machines"] | {HISTORY} | extra)
        self.assertEqual(
            check_schema("machines", actual),
            [Problem(Rule.SCHEMA, f"machines: missing [], unexpected {sorted(extra)}")],
        )

    def test_the_host_probe_finds_and_rejects_obsolete_identity_tables(self) -> None:
        removed = {"sign_in_policy", "workshop_admin_bootstrap"}
        with closing(sqlite3.connect(":memory:")) as connection:
            for table in OWNER_TABLES["prism3d"] | {HISTORY} | removed:
                connection.execute(f"CREATE TABLE {table} (id integer)")
            actual = "\n".join(row[0] for row in connection.execute(SQLITE_SCHEMA_QUERY))
        self.assertEqual(
            check_schema("prism3d", actual),
            [Problem(Rule.SCHEMA, f"prism3d: missing [], unexpected {sorted(removed)}")],
        )

    def test_one_successful_baseline(self) -> None:
        checksum = "a" * 96
        self.assertEqual(check_history("production", f"1|t|{checksum}\n"), [])
        for actual in ("", f"1|f|{checksum}\n", f"1|t|{checksum}\n2|t|{checksum}\n", f"2|t|{checksum}\n"):
            with self.subTest(actual=actual):
                self.assertEqual(check_history("production", actual), [Problem(Rule.HISTORY, "production")])

    def test_slicer_requires_both_browser_preferences_and_their_migration(self) -> None:
        baseline = "_sqlx_migrations\nslice_history\nslice_jobs\nslice_plates\nslice_preferences\n"
        self.assertEqual(check_schema("slicer", baseline + "slice_browser_engines\n"), [])
        self.assertEqual(
            check_schema("slicer", baseline),
            [Problem(Rule.SCHEMA, "slicer: missing ['slice_browser_engines'], unexpected []")],
        )
        first = f"1|t|{'a' * 96}\n"
        self.assertEqual(check_history("slicer", first + f"2|t|{'b' * 96}\n"), [])
        for history in (first, first + f"2|f|{'b' * 96}\n"):
            self.assertEqual(check_history("slicer", history), [Problem(Rule.HISTORY, "slicer")])

    def test_machines_requires_all_migrations_through_part_wear_adjustments(self) -> None:
        checksum = "a" * 96
        old = "".join(f"{version}|t|{checksum}\n" for version in range(1, 10))
        jobs = old + f"10|t|{checksum}\n"
        for history in (old, jobs, jobs + f"11|f|{checksum}\n", old + f"11|t|{checksum}\n"):
            self.assertEqual(check_history("machines", history), [Problem(Rule.HISTORY, "machines")])
        power = jobs + f"11|t|{checksum}\n"
        self.assertEqual(check_history("machines", power), [Problem(Rule.HISTORY, "machines")])
        photos = power + f"12|t|{checksum}\n"
        self.assertEqual(check_history("machines", photos), [Problem(Rule.HISTORY, "machines")])
        plate_alerts = photos + f"13|t|{checksum}\n"
        self.assertEqual(check_history("machines", plate_alerts), [Problem(Rule.HISTORY, "machines")])
        maintenance = plate_alerts + f"14|t|{checksum}\n"
        calendar = maintenance + f"15|t|{checksum}\n"
        evidence = calendar + f"16|t|{checksum}\n"
        hours = evidence + f"17|t|{checksum}\n"
        recommendations = hours + f"18|t|{checksum}\n"
        for history in (maintenance, calendar, evidence, hours, recommendations):
            self.assertEqual(check_history("machines", history), [Problem(Rule.HISTORY, "machines")])
        inventory = recommendations + f"19|t|{checksum}\n"
        self.assertEqual(check_history("machines", inventory), [Problem(Rule.HISTORY, "machines")])
        orders = inventory + f"20|t|{checksum}\n"
        self.assertEqual(check_history("machines", orders), [Problem(Rule.HISTORY, "machines")])
        part_use = orders + f"21|t|{checksum}\n"
        self.assertEqual(check_history("machines", part_use), [Problem(Rule.HISTORY, "machines")])
        individual = part_use + f"22|t|{checksum}\n"
        self.assertEqual(check_history("machines", individual), [Problem(Rule.HISTORY, "machines")])
        supplies = individual + f"23|t|{checksum}\n"
        catalog = supplies + f"24|t|{checksum}\n"
        duration = catalog + f"25|t|{checksum}\n"
        print_wear = duration + f"26|t|{checksum}\n"
        for history in (supplies, catalog, duration, print_wear, print_wear + f"27|f|{checksum}\n"):
            self.assertEqual(check_history("machines", history), [Problem(Rule.HISTORY, "machines")])
        self.assertEqual(check_history("machines", print_wear + f"27|t|{checksum}\n"), [])

    def test_machines_requires_the_history_power_and_job_alert_tables(self) -> None:
        for table in (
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
            "job_alert_policy",
            "job_alert_outbox",
            "power_alert_policy",
            "power_alert_outbox",
            "machine_job_changes",
            "machine_job_streams",
        ):
            before = OWNER_TABLES["machines"] - {table}
            self.assertEqual(
                check_schema("machines", "\n".join(before | {HISTORY})),
                [Problem(Rule.SCHEMA, f"machines: missing ['{table}'], unexpected []")],
            )

    def test_host_requires_all_migrations_through_browser_pairing(self) -> None:
        checksum = "a" * 96
        history = f"1|t|{checksum}\n2|t|{checksum}\n"
        for version in range(3, 12):
            self.assertEqual(check_history("prism3d", history), [Problem(Rule.HISTORY, "prism3d")])
            failed = history + f"{version}|f|{checksum}\n"
            self.assertEqual(check_history("prism3d", failed), [Problem(Rule.HISTORY, "prism3d")])
            history += f"{version}|t|{checksum}\n"
        self.assertEqual(check_history("prism3d", history), [])

    def test_host_requires_the_notification_sign_in_and_store_tables(self) -> None:
        for table in (
            "workshop_initialization",
            "notification_destinations",
            "notification_ledger",
            "notification_receipts",
            "browser_sessions",
            "browser_pairings",
            "browser_pairing_limits",
            "hosted_identity_links",
            "hosted_approval_outcomes",
            "hosted_link_cutoffs",
            "saved_stores",
        ):
            actual = (OWNER_TABLES["prism3d"] | {HISTORY}) - {table}
            self.assertEqual(
                check_schema("prism3d", "\n".join(actual)),
                [Problem(Rule.SCHEMA, f"prism3d: missing ['{table}'], unexpected []")],
            )

    def test_filament_and_projects_require_all_migrations_in_order(self) -> None:
        checksum = "a" * 96
        baseline = f"1|t|{checksum}\n"
        applied = f"2|t|{checksum}\n"
        for owner, latest in (("filament", 7), ("projects", 10)):
            history = baseline + applied
            for version in range(3, latest + 1):
                self.assertEqual(check_history(owner, history), [Problem(Rule.HISTORY, owner)])
                history += f"{version}|t|{checksum}\n"
            self.assertEqual(check_history(owner, history), [])
            for actual in (baseline, applied, applied + baseline, baseline + f"2|f|{checksum}\n"):
                with self.subTest(owner=owner, actual=actual):
                    self.assertEqual(check_history(owner, actual), [Problem(Rule.HISTORY, owner)])

    def test_project_notes_are_required_only_in_the_projects_database(self) -> None:
        projects = (OWNER_TABLES["projects"] | {HISTORY}) - {"project_notes"}
        self.assertEqual(
            check_schema("projects", "\n".join(projects)),
            [Problem(Rule.SCHEMA, "projects: missing ['project_notes'], unexpected []")],
        )
        host = OWNER_TABLES["prism3d"] | {HISTORY, "project_notes"}
        self.assertEqual(
            check_schema("prism3d", "\n".join(host)),
            [Problem(Rule.SCHEMA, "prism3d: missing [], unexpected ['project_notes']")],
        )

    def test_storage_requires_its_own_complete_history(self) -> None:
        checksum = "a" * 96
        versions = [f"{version}|t|{checksum}\n" for version in range(1, 18)]
        self.assertEqual(check_history("storage", "".join(versions)), [])
        self.assertEqual(check_history("storage", "".join(versions[:-1])), [Problem(Rule.HISTORY, "storage")])
        self.assertEqual(
            check_schema("storage", "_sqlx_migrations\nprojects\nstorage_locations\n"),
            [
                Problem(
                    Rule.SCHEMA,
                    "storage: missing ['storage_installation', 'storage_local_enrollments', "
                    "'storage_policies', 'storage_policy_assignments', 'storage_snapshot_pins', "
                    "'storage_snapshot_sets', 'storage_transfers', 'storage_writes'], "
                    "unexpected ['projects']",
                )
            ],
        )
