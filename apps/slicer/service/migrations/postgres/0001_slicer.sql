CREATE TABLE slice_jobs (
    id UUID PRIMARY KEY,
    owner UUID NOT NULL,
    submitted BIGINT NOT NULL,
    expires BIGINT,
    document TEXT NOT NULL
);

CREATE TABLE slice_plates (
    job UUID NOT NULL REFERENCES slice_jobs(id) ON DELETE CASCADE,
    plate UUID NOT NULL,
    input BYTEA NOT NULL,
    output BYTEA,
    PRIMARY KEY (job, plate)
);

CREATE TABLE slice_preferences (
    target TEXT PRIMARY KEY,
    server TEXT NOT NULL
);
