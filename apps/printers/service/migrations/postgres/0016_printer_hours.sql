CREATE TABLE printer_hours_snapshots (
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    from_at timestamptz NOT NULL,
    through_at timestamptz NOT NULL CHECK (through_at >= from_at),
    stream uuid,
    binding uuid,
    job_key text,
    progress_ms bigint NOT NULL CHECK (progress_ms >= 0),
    observed_ms bigint CHECK (observed_ms >= 0),
    reported_ms bigint CHECK (reported_ms >= 0),
    reported_jobs bigint CHECK (reported_jobs >= 0),
    reported_at timestamptz,
    baseline_seconds bigint CHECK (baseline_seconds >= 0),
    baseline_progress_ms bigint CHECK (baseline_progress_ms BETWEEN 0 AND progress_ms),
    baseline_at timestamptz,
    baseline_by uuid,
    PRIMARY KEY (printer_id, from_at),
    CHECK ((reported_ms IS NULL) = (reported_jobs IS NULL)),
    CHECK ((reported_ms IS NULL) = (reported_at IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_progress_ms IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_at IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_by IS NULL))
);

CREATE TABLE printer_hours_jobs (
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    job_key text NOT NULL,
    duration_ms bigint NOT NULL CHECK (duration_ms >= 0),
    observed_at timestamptz NOT NULL,
    terminal boolean NOT NULL,
    PRIMARY KEY (printer_id, job_key)
);
