ALTER TABLE printer_individual_part_moves
    ADD COLUMN catalog_change TEXT CHECK (catalog_change IS NULL OR json_valid(catalog_change));
