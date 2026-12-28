-- Allocate positions by updating a per-place row, never by sequence or
-- completion time. The row stays locked until the session change commits.
create table dryer_completion_streams (
    place_id uuid primary key references places(id) on delete cascade,
    floor bigint not null default 0 check (floor >= 0),
    tail bigint not null default 0 check (tail >= floor)
);
insert into dryer_completion_streams (place_id) select id from places where kind = 'dryer';

create function create_dryer_stream() returns trigger language plpgsql as $$
begin
    insert into dryer_completion_streams (place_id) values (new.id);
    return new;
end $$;
create trigger create_dryer_stream after insert on places
    for each row when (new.kind = 'dryer') execute function create_dryer_stream();

-- Old completions precede every activation. Preserve their revision basis
-- without inventing an order, and keep it independent of journal pruning.
create table dryer_completion_versions (
    session_id uuid primary key references dryer_sessions(id) on delete cascade,
    revision bigint not null default 1 check (revision > 0)
);
insert into dryer_completion_versions (session_id)
    select id from dryer_sessions where ended_at is not null;

-- No session FK: deleting a false detection must not silently remove a position.
create table dryer_completions (
    place_id uuid not null references dryer_completion_streams(place_id) on delete cascade,
    position bigint not null check (position > 0),
    version integer not null,
    session_id uuid not null,
    revision bigint not null check (revision > 0),
    ended_at timestamptz not null,
    first_visible_at timestamptz,
    primary key (place_id, position)
);

create function record_dryer_completion() returns trigger language plpgsql as $$
declare
    next_position bigint;
    next_revision bigint;
begin
    if tg_op = 'UPDATE' and old.ended_at = new.ended_at and old.revision = new.revision then
        return new;
    end if;
    update dryer_completion_streams set tail = tail + 1 where place_id = new.place_id
        returning tail into strict next_position;
    insert into dryer_completion_versions (session_id) values (new.id)
        on conflict (session_id) do update set revision = dryer_completion_versions.revision + 1
        returning revision into next_revision;
    insert into dryer_completions (place_id, position, version, session_id, revision, ended_at)
        values (new.place_id, next_position, 1, new.id, next_revision, new.ended_at);
    return new;
end $$;
create trigger record_dryer_completion after insert or update on dryer_sessions
    for each row when (new.ended_at is not null) execute function record_dryer_completion();
