CREATE TABLE automation_owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    installation UUID NOT NULL,
    timeline UUID NOT NULL
);
CREATE TABLE automation_rules (
    id UUID PRIMARY KEY,
    token UUID NOT NULL,
    document TEXT NOT NULL
);
CREATE TABLE automation_revisions (
    revision UUID PRIMARY KEY,
    rule UUID NOT NULL REFERENCES automation_rules(id),
    previous UUID REFERENCES automation_revisions(revision),
    document TEXT NOT NULL
);
CREATE TABLE automation_receipts (
    revision UUID NOT NULL REFERENCES automation_revisions(revision),
    fact UUID NOT NULL,
    highest TEXT NOT NULL,
    PRIMARY KEY (revision, fact)
);
CREATE TABLE automation_actions (
    action UUID PRIMARY KEY,
    rule UUID NOT NULL REFERENCES automation_rules(id),
    document TEXT NOT NULL
);
