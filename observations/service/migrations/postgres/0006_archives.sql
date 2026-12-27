-- The session link and the complete set of object IDs become visible together.
create table observation_archives (
    id uuid primary key,
    kind text not null check (kind in ('print', 'drying')),
    session_id uuid not null,
    version integer not null check (version = 1),
    plan text not null,
    -- Only an irrevocably abandoned write can have a replacement.
    attempts text not null default '{}',
    objects text,
    -- A closed plan without objects was discarded before linking.
    expired boolean not null default false,
    unique (kind, session_id)
);
