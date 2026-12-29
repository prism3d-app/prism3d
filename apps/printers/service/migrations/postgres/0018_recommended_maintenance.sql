ALTER TABLE printers ADD COLUMN maintenance_recommendations_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE printer_maintenance_tasks
    ADD COLUMN interval_count_half boolean NOT NULL DEFAULT false CHECK (NOT interval_count_half OR interval_count IS NOT NULL),
    ADD COLUMN interval_hours_half boolean NOT NULL DEFAULT false CHECK (NOT interval_hours_half OR interval_hours IS NOT NULL);

-- An empty task reference is intentional after removal. Keep the stable key
-- so a future startup or a return to this model does not recreate the task.
CREATE TABLE printer_maintenance_recommendations (
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    model text NOT NULL,
    recommendation_key text NOT NULL,
    task_id uuid UNIQUE REFERENCES printer_maintenance_tasks (id) ON DELETE SET NULL,
    maker text NOT NULL,
    source_url text NOT NULL,
    minimum integer NOT NULL CHECK (minimum > 0),
    maximum integer NOT NULL CHECK (maximum >= minimum),
    unit text NOT NULL CHECK (unit IN ('days', 'weeks', 'months', 'years', 'hours')),
    PRIMARY KEY (printer_id, model, recommendation_key)
);
