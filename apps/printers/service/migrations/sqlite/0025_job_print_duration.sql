ALTER TABLE jobs ADD COLUMN reported_print_start_ms INTEGER CHECK (reported_print_start_ms >= 0);
ALTER TABLE jobs ADD COLUMN reported_print_ms INTEGER CHECK (reported_print_ms >= 0);
