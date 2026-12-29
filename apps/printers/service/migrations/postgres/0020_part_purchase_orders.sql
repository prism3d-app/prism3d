CREATE TABLE printer_part_orders (
    id UUID PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    identity TEXT NOT NULL,
    import_number BIGINT NOT NULL CHECK (import_number > 0),
    request_digest BYTEA NOT NULL CHECK (octet_length(request_digest) = 32),
    seller TEXT NOT NULL,
    order_number TEXT,
    bought_on DATE,
    currency TEXT,
    author_id UUID NOT NULL,
    added_on TIMESTAMPTZ NOT NULL,
    UNIQUE (identity, import_number)
);

CREATE TABLE printer_part_order_lines (
    order_id UUID NOT NULL REFERENCES printer_part_orders (id),
    line_index INTEGER NOT NULL CHECK (line_index >= 0),
    item_id UUID NOT NULL REFERENCES printer_parts (id),
    printed_name TEXT NOT NULL,
    printed_quantity BIGINT NOT NULL CHECK (printed_quantity >= 0),
    sku TEXT,
    variant TEXT,
    net_total TEXT NOT NULL,
    ordered INTEGER NOT NULL CHECK (ordered > 0),
    received INTEGER NOT NULL CHECK (received >= 0 AND received <= ordered),
    PRIMARY KEY (order_id, line_index)
);

CREATE INDEX printer_part_orders_outstanding ON printer_part_order_lines (order_id)
    WHERE received < ordered;
