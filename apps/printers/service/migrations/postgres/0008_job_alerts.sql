-- Workshop-wide opt-in. Never infer a selection from existing destinations
-- or turn historical job events into pending deliveries.
create table job_alert_policy (
    singleton boolean primary key default true check (singleton),
    revision uuid not null default gen_random_uuid(),
    destinations jsonb not null default '[]' check (jsonb_typeof(destinations) = 'array'),
    started text,
    failed text,
    finished text
);
insert into job_alert_policy default values;

-- Freeze the message and exact destination at observation. Host alone owns
-- receipts; a claimed row surviving interruption is for reconciliation only.
create table job_alert_outbox (
    event_id uuid not null references job_events (id),
    destination_id uuid not null,
    revision uuid not null,
    message text not null check (octet_length(message) between 1 and 4096),
    queued_at timestamptz not null,
    terminal boolean not null,
    claimed boolean not null default false,
    primary key (event_id, destination_id)
);
create index job_alert_pending on job_alert_outbox (queued_at, terminal, event_id);
