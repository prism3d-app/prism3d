ALTER TABLE jobs
    ADD COLUMN reported_print_start_ms bigint CHECK (reported_print_start_ms >= 0),
    ADD COLUMN reported_print_ms bigint CHECK (reported_print_ms >= 0);
