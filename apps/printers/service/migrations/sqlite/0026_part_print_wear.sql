CREATE TABLE printer_part_print_wear (
    job_id BLOB NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    part_id BLOB NOT NULL REFERENCES printer_individual_parts (id),
    opening_revision INTEGER NOT NULL CHECK (opening_revision > 0),
    is_plate INTEGER NOT NULL CHECK (is_plate IN (0, 1)),
    nozzle_position TEXT,
    print_ms INTEGER CHECK (print_ms >= 0),
    prints INTEGER CHECK (prints IS NULL OR (prints = 1 AND is_plate = 1)),
    planned_filament_mg INTEGER CHECK (planned_filament_mg IS NULL OR
        (planned_filament_mg >= 0 AND nozzle_position IS NOT NULL AND is_plate = 0)),
    abrasive_witness TEXT CHECK (abrasive_witness IS NULL OR json_valid(abrasive_witness)),
    abrasive_check_after TEXT,
    planned_abrasive_filament_mm INTEGER,
    CHECK ((abrasive_witness IS NULL) = (abrasive_check_after IS NULL)),
    CHECK (abrasive_witness IS NULL OR (nozzle_position IS NOT NULL AND is_plate = 0)),
    CHECK (planned_abrasive_filament_mm IS NULL OR
        (abrasive_witness IS NOT NULL AND planned_abrasive_filament_mm >= 0)),
    PRIMARY KEY (job_id, part_id)
) STRICT;

CREATE INDEX printer_part_print_wear_part ON printer_part_print_wear (part_id);
CREATE INDEX printer_part_print_wear_due ON printer_part_print_wear (abrasive_check_after, job_id, part_id)
    WHERE abrasive_check_after IS NOT NULL;
