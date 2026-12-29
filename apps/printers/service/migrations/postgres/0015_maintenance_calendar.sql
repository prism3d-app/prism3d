ALTER TABLE machine_profile_preferences ADD COLUMN maintenance_default_group TEXT NOT NULL DEFAULT 'due'
    CHECK (maintenance_default_group IN ('due', 'printer'));

CREATE TABLE printer_maintenance_tasks (
    id uuid PRIMARY KEY,
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    work text NOT NULL,
    part text,
    interval_count integer NOT NULL CHECK (interval_count BETWEEN 1 AND 999),
    interval_unit text NOT NULL CHECK (interval_unit IN ('days', 'weeks', 'months', 'years')),
    created_on date NOT NULL,
    enabled boolean NOT NULL DEFAULT true
);
CREATE INDEX printer_maintenance_tasks_by_printer ON printer_maintenance_tasks (printer_id);

ALTER TABLE printer_maintenance ADD COLUMN task_id uuid REFERENCES printer_maintenance_tasks (id) ON DELETE SET NULL;
CREATE INDEX printer_maintenance_by_task ON printer_maintenance (task_id, performed_on DESC)
    WHERE task_id IS NOT NULL;
