ALTER TABLE printer_maintenance_tasks
    ALTER COLUMN interval_count DROP NOT NULL,
    ALTER COLUMN interval_unit DROP NOT NULL,
    ADD COLUMN interval_hours integer CHECK (interval_hours BETWEEN 1 AND 9999),
    ADD COLUMN created_print_progress bigint CHECK (created_print_progress >= 0),
    ADD CONSTRAINT maintenance_schedule_present CHECK (
        (interval_count IS NULL) = (interval_unit IS NULL)
        AND (interval_count IS NOT NULL OR interval_hours IS NOT NULL)
    );

ALTER TABLE printer_maintenance ADD COLUMN print_progress bigint CHECK (print_progress >= 0);

DROP INDEX printer_maintenance_by_task;
CREATE INDEX printer_maintenance_by_task
    ON printer_maintenance (task_id, performed_on DESC, logged_at DESC, id DESC)
    WHERE task_id IS NOT NULL;
