ALTER TABLE printers ADD COLUMN maintenance_recommendations_enabled INTEGER NOT NULL DEFAULT TRUE
    CHECK (maintenance_recommendations_enabled IN (TRUE, FALSE));

ALTER TABLE printer_maintenance_tasks ADD COLUMN interval_count_half BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (interval_count_half IN (TRUE, FALSE) AND (NOT interval_count_half OR interval_count IS NOT NULL));
ALTER TABLE printer_maintenance_tasks ADD COLUMN interval_hours_half BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (interval_hours_half IN (TRUE, FALSE) AND (NOT interval_hours_half OR interval_hours IS NOT NULL));

-- An empty task reference is intentional after removal. Keep the stable key
-- so a future startup or a return to this model does not recreate the task.
CREATE TABLE printer_maintenance_recommendations (
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    recommendation_key TEXT NOT NULL,
    task_id BLOB UNIQUE REFERENCES printer_maintenance_tasks (id) ON DELETE SET NULL,
    maker TEXT NOT NULL,
    source_url TEXT NOT NULL,
    minimum INTEGER NOT NULL CHECK (minimum > 0),
    maximum INTEGER NOT NULL CHECK (maximum >= minimum),
    unit TEXT NOT NULL CHECK (unit IN ('days', 'weeks', 'months', 'years', 'hours')),
    PRIMARY KEY (printer_id, model, recommendation_key)
);
