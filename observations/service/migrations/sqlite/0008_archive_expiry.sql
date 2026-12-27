-- No implicit deadline for existing sessions. A linked tombstone without
-- a confirmation must replay its original idempotent release requests.
alter table observation_archives add column expires_seconds integer;
alter table observation_archives add column expires_nanos integer
    check ((expires_seconds is null) = (expires_nanos is null)
           and expires_nanos between 0 and 1999999999);
alter table observation_archives add column release_confirmed integer not null default 0
    check (release_confirmed in (0, 1) and (not release_confirmed or (expired and objects is not null)));
alter table observation_archives add column release_turn integer not null default 0
    check (release_turn >= 0);

create index observation_archive_expiry
    on observation_archives (release_confirmed, expired, expires_seconds, expires_nanos, id)
    where objects is not null;
create index observation_archive_retries
    on observation_archives (release_confirmed, expired, release_turn, id)
    where objects is not null;
