CREATE TABLE slice_jobs (
    id BLOB PRIMARY KEY NOT NULL,
    owner BLOB NOT NULL,
    submitted INTEGER NOT NULL,
    expires INTEGER,
    document TEXT NOT NULL
) STRICT;

CREATE TABLE slice_plates (
    job BLOB NOT NULL REFERENCES slice_jobs(id) ON DELETE CASCADE,
    plate BLOB NOT NULL,
    input BLOB NOT NULL,
    output BLOB,
    PRIMARY KEY (job, plate)
) STRICT;

CREATE TABLE slice_preferences (
    target TEXT PRIMARY KEY NOT NULL,
    server TEXT NOT NULL
) STRICT;
