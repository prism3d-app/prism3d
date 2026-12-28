CREATE TABLE printer_maintenance (
    id uuid PRIMARY KEY,
    printer_id uuid NOT NULL REFERENCES printers (id) ON DELETE CASCADE,
    author_id uuid NOT NULL,
    performed_on date NOT NULL,
    logged_at timestamptz NOT NULL DEFAULT now(),
    work text NOT NULL,
    part text,
    note text
);

CREATE INDEX printer_maintenance_history
    ON printer_maintenance (printer_id, performed_on DESC, logged_at DESC, id DESC);
