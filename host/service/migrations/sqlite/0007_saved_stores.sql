CREATE TABLE saved_stores (
    id BLOB NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    homepage TEXT,
    homepage_host TEXT,
    archived BOOLEAN NOT NULL DEFAULT false
);
