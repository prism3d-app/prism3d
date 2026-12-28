CREATE TABLE slice_history (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    identity_id BLOB NOT NULL
) STRICT;

CREATE TABLE slice_jobs (
    id BLOB PRIMARY KEY NOT NULL,
    owner BLOB NOT NULL,
    file_key TEXT NOT NULL,
    position INTEGER NOT NULL UNIQUE,
    pending INTEGER NOT NULL,
    retained INTEGER NOT NULL,
    expires INTEGER,
    document TEXT NOT NULL
) STRICT;

CREATE INDEX slice_file ON slice_jobs (owner, file_key, position);

CREATE TABLE slice_plates (
    job BLOB NOT NULL REFERENCES slice_jobs(id) ON DELETE CASCADE,
    plate BLOB NOT NULL,
    input_id BLOB,
    output_id BLOB,
    CHECK (input_id IS NOT NULL OR output_id IS NOT NULL),
    PRIMARY KEY (job, plate)
) STRICT;

CREATE TABLE slice_preferences (
    target TEXT PRIMARY KEY NOT NULL,
    server TEXT NOT NULL
) STRICT;
