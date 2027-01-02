ALTER TABLE printer_individual_parts
    ADD COLUMN worn BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN wear_revision INTEGER CHECK (wear_revision > 0 AND wear_revision <= revision),
    ADD COLUMN wear_print_ms BIGINT CHECK (wear_print_ms >= 0),
    ADD COLUMN wear_prints BIGINT CHECK (wear_prints >= 0),
    ADD COLUMN wear_planned_filament_mg BIGINT CHECK (wear_planned_filament_mg >= 0),
    ADD COLUMN wear_planned_abrasive_filament_mm BIGINT CHECK (wear_planned_abrasive_filament_mm >= 0);

ALTER TABLE printer_individual_part_moves ADD COLUMN wear_change JSONB;
ALTER TABLE printer_part_print_wear ADD COLUMN closed_revision INTEGER CHECK (closed_revision >= opening_revision);
