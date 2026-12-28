alter table job_alert_policy
    add column progress jsonb not null default
        '{"milestones":[25,50,75],"near_end":95,"milestones_enabled":false,"near_end_enabled":false,"bambu_error_enabled":false}',
    add column photos jsonb not null default '[]' check (jsonb_typeof(photos) = 'array');

-- Observe progress even with alerts off. NULL establishes a baseline on the
-- next verified reading rather than backfilling a print already underway.
alter table jobs
    add column alert_progress double precision check (alert_progress between 0 and 1),
    add column alert_near_end boolean not null default false;

-- The outbox owns alert actions that need not be print history events.
-- Keep original event IDs and claims so this upgrade grants no new send.
alter table job_alert_outbox
    add column job_id uuid references jobs (id),
    add column still_revision uuid,
    add column finish_photo boolean not null default false;
update job_alert_outbox a set job_id = e.job_id from job_events e where a.event_id = e.id;
alter table job_alert_outbox
    alter column job_id set not null,
    drop constraint job_alert_outbox_event_id_fkey;
