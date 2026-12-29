ALTER TABLE printer_maintenance
    ADD COLUMN part_used TEXT CHECK (part_used IS NULL OR json_valid(part_used));
