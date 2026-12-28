alter table job_alert_policy
    add column plate_check_enabled integer not null default 0 check (plate_check_enabled in (0, 1));

-- Preserve all old actions and claims. Only fresh plate checks can supply
-- the live send evidence required by a jobless outbox entry.
alter table job_alert_outbox rename to previous_job_alert_outbox;
create table job_alert_outbox (
    event_id blob not null check (length(event_id) = 16),
    job_id blob references jobs (id),
    destination_id blob not null check (length(destination_id) = 16),
    revision blob not null check (length(revision) = 16),
    message text not null check (length(cast(message as blob)) between 1 and 4096),
    queued_at text not null,
    terminal integer not null check (terminal in (0, 1)),
    claimed integer not null default 0 check (claimed in (0, 1)),
    still_revision blob check (length(still_revision) = 16),
    finish_photo integer not null default 0 check (finish_photo in (0, 1)),
    check (job_id is not null or (terminal = 1 and still_revision is null and finish_photo = 0)),
    primary key (event_id, destination_id)
) strict, without rowid;
insert into job_alert_outbox
    (event_id, job_id, destination_id, revision, message, queued_at, terminal, claimed, still_revision, finish_photo)
select event_id, job_id, destination_id, revision, message, queued_at, terminal, claimed, still_revision, finish_photo
from previous_job_alert_outbox;
drop table previous_job_alert_outbox;
create index job_alert_pending on job_alert_outbox (queued_at, terminal, event_id);
