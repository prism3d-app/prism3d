-- Transient: a request is not a grant. The approving session identifies
-- the immutable profile, exact sign-in method and grant version to recheck.
create table browser_pairings (
    id uuid primary key,
    installation_id uuid not null,
    origin text not null,
    purpose text not null check (purpose in ('session', 'passkey')),
    binding_digest bytea not null check (octet_length(binding_digest) = 32),
    code_digest bytea not null unique check (octet_length(code_digest) = 32),
    expires_at timestamptz not null,
    state text not null default 'pending'
        check (state in ('pending', 'approved', 'denied', 'cancelled', 'consumed')),
    approver_id uuid,
    approving_passkey_id uuid,
    check ((state in ('approved', 'consumed')) = (approver_id is not null)),
    check ((approver_id is null) = (approving_passkey_id is null))
);
create index browser_pairings_expiry on browser_pairings (expires_at);

create table browser_pairing_limits (
    bucket bytea primary key check (octet_length(bucket) = 32),
    attempts integer not null check (attempts > 0),
    expires_at timestamptz not null
);
create index browser_pairing_limits_expiry on browser_pairing_limits (expires_at);
