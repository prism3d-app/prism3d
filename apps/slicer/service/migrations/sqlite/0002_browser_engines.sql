CREATE TABLE slice_browser_engines (
    owner BLOB PRIMARY KEY NOT NULL,
    revision BLOB NOT NULL,
    enabled TEXT NOT NULL
) STRICT;
