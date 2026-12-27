-- Workshop-wide opt-in. Never infer a selection from existing destinations
-- or turn historical job events into pending deliveries.
create table job_alert_policy (
    singleton integer primary key default 1 check (singleton = 1),
    revision blob not null default (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
            || substr('88889999AAAABBBB', instr('0123456789ABCDEF', substr(hex(randomblob(1)), 1, 1)), 1)
            || substr(hex(randomblob(8)), 2))
    ) check (length(revision) = 16),
    destinations text not null default '[]' check (json_valid(destinations) and json_type(destinations) = 'array'),
    started text,
    failed text,
    finished text
) strict, without rowid;
insert into job_alert_policy default values;

-- Freeze the message and exact destination at observation. Host alone owns
-- receipts; a claimed row surviving interruption is for reconciliation only.
create table job_alert_outbox (
    event_id blob not null references job_events (id),
    destination_id blob not null check (length(destination_id) = 16),
    revision blob not null check (length(revision) = 16),
    message text not null check (length(cast(message as blob)) between 1 and 4096),
    queued_at text not null,
    terminal integer not null check (terminal in (0, 1)),
    claimed integer not null default 0 check (claimed in (0, 1)),
    primary key (event_id, destination_id)
) strict, without rowid;
create index job_alert_pending on job_alert_outbox (queued_at, terminal, event_id);
