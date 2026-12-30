CREATE TABLE slice_browser_engines (
    owner UUID PRIMARY KEY,
    revision UUID NOT NULL,
    enabled TEXT NOT NULL
);
