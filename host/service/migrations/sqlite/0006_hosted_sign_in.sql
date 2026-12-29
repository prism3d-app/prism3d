-- UUIDs are SQLx's 16-byte BLOBs; UTC instants use the Host's fixed-width text.
create table hosted_identity_links (
    id blob not null primary key check (length(id) = 16),
    registration_id blob not null check (length(registration_id) = 16),
    issuer text not null,
    subject blob not null check (length(subject) = 16),
    profile_id blob not null references profiles (id) on delete cascade check (length(profile_id) = 16),
    unique (registration_id, issuer, subject)
) strict;
create index hosted_identity_links_profile on hosted_identity_links (profile_id);

-- Pending intent and terminal receipts stay local to the Workshop.
create table hosted_approval_outcomes (
    local_scope blob not null check (length(local_scope) = 16),
    registration_id blob not null check (length(registration_id) = 16),
    request_id blob not null check (length(request_id) = 16),
    state text not null check (state in ('pending', 'cancelled', 'completed')),
    intent_digest blob not null check (length(intent_digest) = 32),
    result_id blob check (length(result_id) = 16),
    expires_at text not null,
    primary key (local_scope, registration_id, request_id),
    unique (local_scope, registration_id, result_id),
    check ((state = 'completed') = (result_id is not null))
) strict;
create index hosted_approval_outcomes_expiry on hosted_approval_outcomes (expires_at);
