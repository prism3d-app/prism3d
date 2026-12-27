-- SQLite's writer reservation orders each place's positions with session commits.
create table dryer_completion_streams (
    place_id blob primary key references places(id) on delete cascade,
    floor integer not null default 0 check (floor >= 0),
    tail integer not null default 0 check (tail >= floor)
) strict;
insert into dryer_completion_streams (place_id) select id from places where kind = 'dryer';
create trigger create_dryer_stream after insert on places when new.kind = 'dryer'
begin
    insert into dryer_completion_streams (place_id) values (new.id);
end;

-- Old completions precede every activation. Preserve their revision basis
-- without inventing an order, and keep it independent of journal pruning.
create table dryer_completion_versions (
    session_id blob primary key references dryer_sessions(id) on delete cascade,
    revision integer not null default 1 check (revision > 0)
) strict;
insert into dryer_completion_versions (session_id)
    select id from dryer_sessions where ended_at is not null;

-- No session FK: deleting a false detection must not silently remove a position.
create table dryer_completions (
    place_id blob not null references dryer_completion_streams(place_id) on delete cascade,
    position integer not null check (position > 0),
    version integer not null,
    session_id blob not null check (length(session_id) = 16),
    revision integer not null check (revision > 0),
    ended_at text not null,
    first_visible_at text,
    primary key (place_id, position)
) strict;

create trigger insert_dryer_completion after insert on dryer_sessions when new.ended_at is not null
begin
    update dryer_completion_streams set tail = tail + 1 where place_id = new.place_id;
    insert into dryer_completion_versions (session_id) values (new.id);
    insert into dryer_completions (place_id, position, version, session_id, revision, ended_at)
        values (new.place_id, (select tail from dryer_completion_streams where place_id = new.place_id),
                1, new.id, 1, new.ended_at);
end;

create trigger update_dryer_completion after update on dryer_sessions
    when new.ended_at is not null and (new.ended_at is not old.ended_at or new.revision <> old.revision)
begin
    update dryer_completion_streams set tail = tail + 1 where place_id = new.place_id;
    insert into dryer_completion_versions (session_id) values (new.id)
        on conflict (session_id) do update set revision = revision + 1;
    insert into dryer_completions (place_id, position, version, session_id, revision, ended_at)
        values (new.place_id, (select tail from dryer_completion_streams where place_id = new.place_id),
                1, new.id, (select revision from dryer_completion_versions where session_id = new.id),
                new.ended_at);
end;
