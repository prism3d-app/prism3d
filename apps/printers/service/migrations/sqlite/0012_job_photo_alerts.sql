alter table job_alert_policy
    add column progress text not null default
        '{"milestones":[25,50,75],"near_end":95,"milestones_enabled":false,"near_end_enabled":false,"bambu_error_enabled":false}'
        check (json_valid(progress) and json_type(progress) = 'object');
alter table job_alert_policy
    add column photos text not null default '[]' check (json_valid(photos) and json_type(photos) = 'array');

-- NULL establishes a baseline rather than backfilling an active print.
alter table jobs add column alert_progress real check (alert_progress between 0 and 1);
alter table jobs add column alert_near_end integer not null default 0 check (alert_near_end in (0, 1));

-- Alert actions need not be print history events. Preserve existing claims.
alter table job_alert_outbox rename to previous_job_alert_outbox;
create table job_alert_outbox (
    event_id blob not null check (length(event_id) = 16),
    job_id blob not null references jobs (id),
    destination_id blob not null check (length(destination_id) = 16),
    revision blob not null check (length(revision) = 16),
    message text not null check (length(cast(message as blob)) between 1 and 4096),
    queued_at text not null,
    terminal integer not null check (terminal in (0, 1)),
    claimed integer not null default 0 check (claimed in (0, 1)),
    still_revision blob check (length(still_revision) = 16),
    finish_photo integer not null default 0 check (finish_photo in (0, 1)),
    primary key (event_id, destination_id)
) strict, without rowid;
insert into job_alert_outbox (event_id, job_id, destination_id, revision, message, queued_at, terminal, claimed)
select o.event_id, e.job_id, o.destination_id, o.revision, o.message, o.queued_at, o.terminal, o.claimed
from previous_job_alert_outbox o join job_events e on e.id = o.event_id;
drop table previous_job_alert_outbox;
create index job_alert_pending on job_alert_outbox (queued_at, terminal, event_id);
