CREATE TABLE printer_hours_snapshots (
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    from_at TEXT NOT NULL,
    through_at TEXT NOT NULL CHECK (through_at >= from_at),
    stream BLOB,
    binding BLOB,
    job_key TEXT,
    progress_ms INTEGER NOT NULL CHECK (progress_ms >= 0),
    observed_ms INTEGER CHECK (observed_ms >= 0),
    reported_ms INTEGER CHECK (reported_ms >= 0),
    reported_jobs INTEGER CHECK (reported_jobs >= 0),
    reported_at TEXT,
    baseline_seconds INTEGER CHECK (baseline_seconds >= 0),
    baseline_progress_ms INTEGER CHECK (baseline_progress_ms BETWEEN 0 AND progress_ms),
    baseline_at TEXT,
    baseline_by BLOB,
    PRIMARY KEY (printer_id, from_at),
    CHECK ((reported_ms IS NULL) = (reported_jobs IS NULL)),
    CHECK ((reported_ms IS NULL) = (reported_at IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_progress_ms IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_at IS NULL)),
    CHECK ((baseline_seconds IS NULL) = (baseline_by IS NULL))
);

CREATE TABLE printer_hours_jobs (
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    job_key TEXT NOT NULL,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    observed_at TEXT NOT NULL,
    terminal BOOLEAN NOT NULL CHECK (terminal IN (TRUE, FALSE)),
    PRIMARY KEY (printer_id, job_key)
);
