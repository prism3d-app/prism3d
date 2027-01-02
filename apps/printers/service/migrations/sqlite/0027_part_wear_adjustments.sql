ALTER TABLE printer_individual_parts ADD COLUMN worn INTEGER NOT NULL DEFAULT 0 CHECK (worn IN (0, 1));
ALTER TABLE printer_individual_parts ADD COLUMN wear_revision INTEGER CHECK (wear_revision > 0 AND wear_revision <= revision);
ALTER TABLE printer_individual_parts ADD COLUMN wear_print_ms INTEGER CHECK (wear_print_ms >= 0);
ALTER TABLE printer_individual_parts ADD COLUMN wear_prints INTEGER CHECK (wear_prints >= 0);
ALTER TABLE printer_individual_parts ADD COLUMN wear_planned_filament_mg INTEGER CHECK (wear_planned_filament_mg >= 0);
ALTER TABLE printer_individual_parts ADD COLUMN wear_planned_abrasive_filament_mm INTEGER CHECK (wear_planned_abrasive_filament_mm >= 0);

ALTER TABLE printer_individual_part_moves ADD COLUMN wear_change TEXT CHECK (wear_change IS NULL OR json_valid(wear_change));
ALTER TABLE printer_part_print_wear ADD COLUMN closed_revision INTEGER CHECK (closed_revision >= opening_revision);
