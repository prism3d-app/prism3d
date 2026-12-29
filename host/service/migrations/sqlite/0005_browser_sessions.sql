-- UTC timestamps use the Host's fixed-width SQLx format.
create table browser_sessions (
    id blob not null primary key check (length(id) = 16),
    installation_id blob not null check (length(installation_id) = 16),
    profile_id blob not null references profiles (id) on delete cascade,
    secret_digest blob not null unique check (length(secret_digest) = 32),
    access_version integer not null,
    way text not null check (json_valid(way)),
    mode text not null check (mode in ('personal', 'shared')),
    created_at text not null,
    last_activity_at text not null,
    absolute_deadline text not null,
    idle_deadline text,
    direct_proof_at text,
    revoked_at text,
    check ((mode = 'shared') = (idle_deadline is not null))
) strict;
create index browser_sessions_profile on browser_sessions (profile_id);
