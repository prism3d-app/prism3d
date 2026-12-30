-- Keep the same transient state and UTC timestamp format as the Host sessions.
create table browser_pairings (
    id blob not null primary key check (length(id) = 16),
    installation_id blob not null check (length(installation_id) = 16),
    origin text not null,
    purpose text not null check (purpose in ('session', 'passkey')),
    binding_digest blob not null check (length(binding_digest) = 32),
    code_digest blob not null unique check (length(code_digest) = 32),
    expires_at text not null,
    state text not null default 'pending'
        check (state in ('pending', 'approved', 'denied', 'cancelled', 'consumed')),
    approver_id blob check (length(approver_id) = 16),
    approving_passkey_id blob check (length(approving_passkey_id) = 16),
    check ((state in ('approved', 'consumed')) = (approver_id is not null)),
    check ((approver_id is null) = (approving_passkey_id is null))
) strict;
create index browser_pairings_expiry on browser_pairings (expires_at);

create table browser_pairing_limits (
    bucket blob not null primary key check (length(bucket) = 32),
    attempts integer not null check (attempts > 0),
    expires_at text not null
) strict;
create index browser_pairing_limits_expiry on browser_pairing_limits (expires_at);
