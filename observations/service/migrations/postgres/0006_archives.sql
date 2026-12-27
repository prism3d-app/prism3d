-- The session link and the complete set of object IDs become visible together.
create table observation_archives (
    id uuid primary key,
    kind text not null check (kind in ('print', 'drying')),
    session_id uuid not null,
    version integer not null check (version = 1),
    plan text not null,
    objects text,
    expired boolean not null default false,
    check (not expired or objects is not null),
    unique (kind, session_id)
);
