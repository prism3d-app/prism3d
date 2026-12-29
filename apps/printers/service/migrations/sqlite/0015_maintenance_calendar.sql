ALTER TABLE machine_profile_preferences ADD COLUMN maintenance_default_group TEXT NOT NULL DEFAULT 'due'
    CHECK (maintenance_default_group IN ('due', 'printer'));

CREATE TABLE printer_maintenance_tasks (
    id BLOB PRIMARY KEY NOT NULL,
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    work TEXT NOT NULL,
    part TEXT,
    interval_count INTEGER NOT NULL CHECK (interval_count BETWEEN 1 AND 999),
    interval_unit TEXT NOT NULL CHECK (interval_unit IN ('days', 'weeks', 'months', 'years')),
    created_on TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE CHECK (enabled IN (TRUE, FALSE))
);
CREATE INDEX printer_maintenance_tasks_by_printer ON printer_maintenance_tasks (printer_id);

ALTER TABLE printer_maintenance ADD COLUMN task_id BLOB REFERENCES printer_maintenance_tasks (id) ON DELETE SET NULL;
CREATE INDEX printer_maintenance_by_task ON printer_maintenance (task_id, performed_on DESC)
    WHERE task_id IS NOT NULL;
