-- One proof per browser, independent of the passkey or provider link.
create table browser_sessions (
    id uuid primary key,
    installation_id uuid not null,
    profile_id uuid not null references profiles (id) on delete cascade,
    secret_digest bytea not null unique check (octet_length(secret_digest) = 32),
    access_version bigint not null,
    way jsonb not null,
    mode text not null check (mode in ('personal', 'shared')),
    created_at timestamptz not null,
    last_activity_at timestamptz not null,
    absolute_deadline timestamptz not null,
    idle_deadline timestamptz,
    direct_proof_at timestamptz,
    revoked_at timestamptz,
    check ((mode = 'shared') = (idle_deadline is not null))
);
create index browser_sessions_profile on browser_sessions (profile_id);
