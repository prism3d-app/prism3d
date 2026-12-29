-- Rebuild both tables so foreign keys stay enabled throughout the migration.
CREATE TABLE printer_maintenance_tasks_next (
    id BLOB PRIMARY KEY NOT NULL,
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    work TEXT NOT NULL,
    part TEXT,
    interval_count INTEGER CHECK (interval_count BETWEEN 1 AND 999),
    interval_unit TEXT CHECK (interval_unit IN ('days', 'weeks', 'months', 'years')),
    interval_hours INTEGER CHECK (interval_hours BETWEEN 1 AND 9999),
    created_on TEXT NOT NULL,
    created_print_progress INTEGER CHECK (created_print_progress >= 0),
    enabled BOOLEAN NOT NULL DEFAULT TRUE CHECK (enabled IN (TRUE, FALSE)),
    CHECK (
        (interval_count IS NULL) = (interval_unit IS NULL)
        AND (interval_count IS NOT NULL OR interval_hours IS NOT NULL)
    )
);
INSERT INTO printer_maintenance_tasks_next
    (id, printer_id, work, part, interval_count, interval_unit, created_on, enabled)
SELECT id, printer_id, work, part, interval_count, interval_unit, created_on, enabled
FROM printer_maintenance_tasks;

CREATE TABLE printer_maintenance_next (
    id BLOB PRIMARY KEY NOT NULL,
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    author_id BLOB NOT NULL,
    performed_on TEXT NOT NULL,
    logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
    work TEXT NOT NULL,
    part TEXT,
    note TEXT,
    task_id BLOB REFERENCES printer_maintenance_tasks_next (id) ON DELETE SET NULL,
    print_progress INTEGER CHECK (print_progress >= 0)
);
INSERT INTO printer_maintenance_next
    (id, printer_id, author_id, performed_on, logged_at, work, part, note, task_id)
SELECT id, printer_id, author_id, performed_on, logged_at, work, part, note, task_id
FROM printer_maintenance;

DROP TABLE printer_maintenance;
DROP TABLE printer_maintenance_tasks;
ALTER TABLE printer_maintenance_tasks_next RENAME TO printer_maintenance_tasks;
ALTER TABLE printer_maintenance_next RENAME TO printer_maintenance;

CREATE INDEX printer_maintenance_tasks_by_printer ON printer_maintenance_tasks (printer_id);
CREATE INDEX printer_maintenance_history
    ON printer_maintenance (printer_id, performed_on DESC, logged_at DESC, id DESC);
CREATE INDEX printer_maintenance_by_task
    ON printer_maintenance (task_id, performed_on DESC, logged_at DESC, id DESC)
    WHERE task_id IS NOT NULL;
