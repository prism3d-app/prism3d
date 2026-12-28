-- The episode latch is per printer, not per edit or destination. It
-- survives disabling and re-review; only a new measured recovery clears it.
create table power_alert_policy (
    printer_id uuid primary key references printers (id) on delete cascade,
    revision uuid not null,
    binding uuid not null,
    source_revision uuid not null,
    threshold double precision not null check (threshold >= 0 and threshold < 'Infinity'::double precision),
    destinations jsonb not null check (jsonb_typeof(destinations) = 'array'),
    message text not null check (octet_length(message) between 1 and 512),
    enabled boolean not null,
    active boolean not null default false,
    after_ns bigint not null
);

-- No cascading delete: a claimed send can still require reconciliation.
create table power_alert_outbox (
    event_id uuid not null,
    destination_id uuid not null,
    revision uuid not null,
    printer_id uuid not null,
    policy_revision uuid not null,
    message text not null check (octet_length(message) between 1 and 4096),
    queued_at timestamptz not null,
    claimed boolean not null default false,
    primary key (event_id, destination_id)
);
create index power_alert_pending on power_alert_outbox (queued_at, event_id);
create index power_alert_printer on power_alert_outbox (printer_id) where not claimed;
