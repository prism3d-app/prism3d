CREATE TABLE automation_owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    installation BLOB NOT NULL,
    timeline BLOB NOT NULL
);
CREATE TABLE automation_rules (
    id BLOB PRIMARY KEY NOT NULL,
    token BLOB NOT NULL,
    document TEXT NOT NULL
);
CREATE TABLE automation_revisions (
    revision BLOB PRIMARY KEY NOT NULL,
    rule BLOB NOT NULL REFERENCES automation_rules(id),
    previous BLOB REFERENCES automation_revisions(revision),
    document TEXT NOT NULL
);
-- Receipt identity outlives bounded display history.
CREATE TABLE automation_receipts (
    revision BLOB NOT NULL REFERENCES automation_revisions(revision),
    fact BLOB NOT NULL,
    highest TEXT NOT NULL,
    PRIMARY KEY (revision, fact)
);
CREATE TABLE automation_actions (
    action BLOB PRIMARY KEY NOT NULL,
    rule BLOB NOT NULL REFERENCES automation_rules(id),
    document TEXT NOT NULL
);
