CREATE TABLE printer_parts (
    id BLOB NOT NULL PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    on_hand INTEGER NOT NULL CHECK (on_hand >= 0),
    details TEXT NOT NULL CHECK (json_valid(details))
);

CREATE TABLE printer_part_movements (
    id BLOB NOT NULL PRIMARY KEY,
    part_id BLOB NOT NULL REFERENCES printer_parts (id),
    part_revision INTEGER NOT NULL CHECK (part_revision > 0),
    kind TEXT NOT NULL CHECK (kind IN ('opening', 'receipt', 'use', 'return', 'correction')),
    previous_count INTEGER NOT NULL CHECK (previous_count >= 0),
    on_hand INTEGER NOT NULL CHECK (on_hand >= 0),
    author_id BLOB NOT NULL,
    logged_at TEXT NOT NULL,
    note TEXT,
    UNIQUE (part_id, part_revision)
);
