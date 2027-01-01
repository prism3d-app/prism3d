CREATE TABLE printer_individual_parts (
    id BLOB NOT NULL PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    details TEXT NOT NULL CHECK (json_valid(details)),
    place_kind TEXT NOT NULL,
    place_name TEXT,
    printer_id BLOB REFERENCES printers (id),
    CHECK (
        (place_kind IN ('holding', 'retired') AND place_name IS NULL AND printer_id IS NULL)
        OR (place_kind = 'shelf' AND place_name IS NOT NULL AND printer_id IS NULL)
        OR (place_kind = 'printer' AND place_name IS NOT NULL AND printer_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX printer_individual_parts_position
    ON printer_individual_parts (printer_id, place_name) WHERE printer_id IS NOT NULL;

CREATE TABLE printer_individual_part_moves (
    part_id BLOB NOT NULL REFERENCES printer_individual_parts (id),
    part_revision INTEGER NOT NULL CHECK (part_revision > 0),
    previous_place TEXT CHECK (json_valid(previous_place)),
    destination TEXT NOT NULL CHECK (json_valid(destination)),
    actor TEXT NOT NULL CHECK (json_valid(actor)),
    logged_at TEXT NOT NULL,
    PRIMARY KEY (part_id, part_revision)
);
