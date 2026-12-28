CREATE TABLE slice_history (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    identity_id UUID NOT NULL
);

CREATE TABLE slice_jobs (
    id UUID PRIMARY KEY,
    owner UUID NOT NULL,
    file_key TEXT NOT NULL,
    position BIGINT NOT NULL UNIQUE,
    pending BIGINT NOT NULL,
    retained BIGINT NOT NULL,
    expires BIGINT,
    document TEXT NOT NULL
);

CREATE INDEX slice_file ON slice_jobs (owner, file_key, position);

CREATE TABLE slice_plates (
    job UUID NOT NULL REFERENCES slice_jobs(id) ON DELETE CASCADE,
    plate UUID NOT NULL,
    input_id UUID,
    output_id UUID,
    CHECK (input_id IS NOT NULL OR output_id IS NOT NULL),
    PRIMARY KEY (job, plate)
);

CREATE TABLE slice_preferences (
    target TEXT PRIMARY KEY,
    server TEXT NOT NULL
);
