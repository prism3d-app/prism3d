CREATE TABLE printer_maintenance (
    id BLOB PRIMARY KEY NOT NULL,
    printer_id BLOB NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    author_id BLOB NOT NULL,
    performed_on TEXT NOT NULL,
    logged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')),
    work TEXT NOT NULL,
    part TEXT,
    note TEXT
);

CREATE INDEX printer_maintenance_history
    ON printer_maintenance (printer_id, performed_on DESC, logged_at DESC, id DESC);
