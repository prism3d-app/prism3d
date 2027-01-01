CREATE TABLE printer_individual_parts (
    id UUID PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    details JSONB NOT NULL,
    place_kind TEXT NOT NULL,
    place_name TEXT,
    printer_id UUID REFERENCES printers (id),
    CHECK (
        (place_kind IN ('holding', 'retired') AND place_name IS NULL AND printer_id IS NULL)
        OR (place_kind = 'shelf' AND place_name IS NOT NULL AND printer_id IS NULL)
        OR (place_kind = 'printer' AND place_name IS NOT NULL AND printer_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX printer_individual_parts_position
    ON printer_individual_parts (printer_id, place_name) WHERE printer_id IS NOT NULL;

CREATE TABLE printer_individual_part_moves (
    part_id UUID NOT NULL REFERENCES printer_individual_parts (id),
    part_revision INTEGER NOT NULL CHECK (part_revision > 0),
    previous_place JSONB,
    destination JSONB NOT NULL,
    actor JSONB NOT NULL,
    logged_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (part_id, part_revision)
);
