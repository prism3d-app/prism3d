CREATE TABLE printer_parts (
    id UUID PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    on_hand INTEGER NOT NULL CHECK (on_hand >= 0),
    details JSONB NOT NULL
);

CREATE TABLE printer_part_movements (
    id UUID PRIMARY KEY,
    part_id UUID NOT NULL REFERENCES printer_parts (id),
    part_revision INTEGER NOT NULL CHECK (part_revision > 0),
    kind TEXT NOT NULL CHECK (kind IN ('opening', 'receipt', 'use', 'return', 'correction')),
    previous_count INTEGER NOT NULL CHECK (previous_count >= 0),
    on_hand INTEGER NOT NULL CHECK (on_hand >= 0),
    author_id UUID NOT NULL,
    logged_at TIMESTAMPTZ NOT NULL,
    note TEXT,
    UNIQUE (part_id, part_revision)
);
