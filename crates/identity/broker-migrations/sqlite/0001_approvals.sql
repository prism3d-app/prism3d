-- "P3ID". This belongs to the broker, not the Workshop or its identity database.
PRAGMA application_id = 1345538372;

CREATE TABLE approval_requests (
    id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 16),
    installation BLOB NOT NULL CHECK (length(installation) = 16),
    origin TEXT NOT NULL,
    binding TEXT NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > 0),
    state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'cancelled', 'acknowledged')),
    result_id BLOB UNIQUE CHECK (result_id IS NULL OR length(result_id) = 16),
    assertion TEXT,
    CHECK ((result_id IS NOT NULL) = (state IN ('confirmed', 'acknowledged'))),
    CHECK ((assertion IS NOT NULL) = (state = 'confirmed'))
) STRICT;

CREATE TABLE approval_replays (
    installation BLOB NOT NULL CHECK (length(installation) = 16),
    assertion_id BLOB NOT NULL CHECK (length(assertion_id) = 16),
    expires_at INTEGER NOT NULL CHECK (expires_at > 0),
    PRIMARY KEY (installation, assertion_id)
) STRICT;

CREATE INDEX approval_replays_expiry ON approval_replays (expires_at);
