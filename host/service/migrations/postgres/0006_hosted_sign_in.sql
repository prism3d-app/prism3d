-- Hosted identities are scoped to a broker registration, not a direct provider link.
create table hosted_identity_links (
    id uuid primary key,
    registration_id uuid not null,
    issuer text not null,
    subject uuid not null,
    profile_id uuid not null references profiles (id) on delete cascade,
    unique (registration_id, issuer, subject)
);
create index hosted_identity_links_profile on hosted_identity_links (profile_id);

-- Pending intent and terminal receipts stay local to the Workshop.
create table hosted_approval_outcomes (
    local_scope uuid not null,
    registration_id uuid not null,
    request_id uuid not null,
    state text not null check (state in ('pending', 'cancelled', 'completed')),
    intent_digest bytea not null check (octet_length(intent_digest) = 32),
    result_id uuid,
    expires_at timestamptz not null,
    primary key (local_scope, registration_id, request_id),
    unique (local_scope, registration_id, result_id),
    check ((state = 'completed') = (result_id is not null))
);
create index hosted_approval_outcomes_expiry on hosted_approval_outcomes (expires_at);
