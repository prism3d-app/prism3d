CREATE INDEX approval_requests_expiry ON approval_requests (expires_at);

CREATE TABLE approval_links (
    request_id BLOB PRIMARY KEY NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
    handle BLOB NOT NULL UNIQUE CHECK (length(handle) = 16),
    comparison_code TEXT NOT NULL CHECK (comparison_code GLOB '[0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]')
) STRICT;

CREATE TABLE approval_ceremonies (
    id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 16),
    request_id BLOB NOT NULL REFERENCES approval_links(request_id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
    browser_digest BLOB NOT NULL CHECK (length(browser_digest) = 32),
    verifier TEXT,
    nonce TEXT,
    subject TEXT,
    authenticated_at INTEGER,
    CHECK ((verifier IS NULL) = (nonce IS NULL)),
    CHECK (subject IS NULL OR verifier IS NULL),
    CHECK (authenticated_at IS NULL OR (subject IS NOT NULL AND provider = 'google'))
) STRICT;
CREATE INDEX approval_ceremonies_request ON approval_ceremonies (request_id);

-- Each issuer/subject has its own opaque account. There is no merge-by-email path.
CREATE TABLE hosted_accounts (
    id BLOB PRIMARY KEY NOT NULL CHECK (length(id) = 16),
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    UNIQUE (issuer, subject)
) STRICT;

CREATE TABLE hosted_subjects (
    account BLOB NOT NULL REFERENCES hosted_accounts(id),
    installation BLOB NOT NULL CHECK (length(installation) = 16),
    subject BLOB NOT NULL UNIQUE CHECK (length(subject) = 16),
    PRIMARY KEY (account, installation)
) STRICT;
