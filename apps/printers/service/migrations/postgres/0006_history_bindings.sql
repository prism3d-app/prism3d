-- A disconnected revision remains pending until Observations acknowledges
-- retirement. Do not cascade printer deletion into this table.
create table printer_history_bindings (
    printer_id uuid not null,
    connection_revision uuid not null,
    capability text not null check (capability in ('temperature', 'fan')),
    channel uuid not null,
    browser_key text,
    -- Preserve the exact inclusive boundary, including Chrono leap seconds.
    first_seconds bigint not null,
    first_nanos integer not null check (first_nanos between 0 and 1999999999),
    primary key (printer_id, connection_revision, capability, channel)
);
