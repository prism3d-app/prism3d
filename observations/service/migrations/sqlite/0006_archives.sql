-- One immutable intent per qualified session. A NULL object set is not
-- published. Keep expired receipts so release can resume without relinking.
create table observation_archives (
    id blob primary key check (length(id) = 16),
    kind text not null check (kind in ('print', 'drying')),
    session_id blob not null check (length(session_id) = 16),
    version integer not null check (version = 1),
    plan text not null,
    -- Only an irrevocably abandoned write can have a replacement.
    attempts text not null default '{}',
    objects text,
    -- A closed plan without objects was discarded before linking.
    expired integer not null default 0 check (expired in (0, 1)),
    unique (kind, session_id)
) strict;
