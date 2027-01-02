CREATE TABLE printer_part_print_wear (
    job_id UUID NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    part_id UUID NOT NULL REFERENCES printer_individual_parts (id),
    opening_revision INTEGER NOT NULL CHECK (opening_revision > 0),
    is_plate BOOLEAN NOT NULL,
    nozzle_position TEXT,
    print_ms BIGINT CHECK (print_ms >= 0),
    prints INTEGER CHECK (prints IS NULL OR (prints = 1 AND is_plate)),
    planned_filament_mg BIGINT CHECK (planned_filament_mg IS NULL OR
        (planned_filament_mg >= 0 AND nozzle_position IS NOT NULL AND NOT is_plate)),
    PRIMARY KEY (job_id, part_id)
);

CREATE INDEX printer_part_print_wear_part ON printer_part_print_wear (part_id);
