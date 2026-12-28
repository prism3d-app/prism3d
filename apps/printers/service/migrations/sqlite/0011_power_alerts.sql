-- The episode latch is per printer, not per edit or destination. It
-- survives disabling and re-review; only a new measured recovery clears it.
create table power_alert_policy (
    printer_id blob primary key references printers (id) on delete cascade,
    revision blob not null check (length(revision) = 16),
    binding blob not null check (length(binding) = 16),
    source_revision blob not null check (length(source_revision) = 16),
    threshold real not null check (threshold >= 0 and threshold < 1e999),
    destinations text not null check (json_valid(destinations) and json_type(destinations) = 'array'),
    message text not null check (length(cast(message as blob)) between 1 and 512),
    enabled integer not null check (enabled in (0, 1)),
    active integer not null default 0 check (active in (0, 1)),
    after_ns integer not null
) strict, without rowid;

-- No cascading delete: a claimed send can still require reconciliation.
create table power_alert_outbox (
    event_id blob not null check (length(event_id) = 16),
    destination_id blob not null check (length(destination_id) = 16),
    revision blob not null check (length(revision) = 16),
    printer_id blob not null check (length(printer_id) = 16),
    policy_revision blob not null check (length(policy_revision) = 16),
    message text not null check (length(cast(message as blob)) between 1 and 4096),
    queued_at text not null,
    claimed integer not null default 0 check (claimed in (0, 1)),
    primary key (event_id, destination_id)
) strict, without rowid;
create index power_alert_pending on power_alert_outbox (queued_at, event_id);
create index power_alert_printer on power_alert_outbox (printer_id) where not claimed;
