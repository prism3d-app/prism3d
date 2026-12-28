alter table job_alert_policy add column plate_check_enabled boolean not null default false;

-- A plate check need not be associated with a print. Its send evidence is
-- process-local, never a camera request or an image stored in the outbox.
alter table job_alert_outbox
    alter column job_id drop not null,
    add check (job_id is not null or (terminal and still_revision is null and not finish_photo));
