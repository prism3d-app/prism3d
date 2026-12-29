CREATE TABLE saved_stores (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    name_key text NOT NULL,
    homepage text,
    homepage_host text,
    archived boolean NOT NULL DEFAULT false
);
