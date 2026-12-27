-- A disconnected revision remains pending until Observations acknowledges
-- retirement. Do not cascade printer deletion into this table.
create table printer_history_bindings (
    printer_id blob not null check (length(printer_id) = 16),
    connection_revision blob not null check (length(connection_revision) = 16),
    capability text not null check (capability in ('temperature', 'fan')),
    channel blob not null check (length(channel) = 16),
    browser_key text,
    -- Preserve the exact inclusive boundary, including Chrono leap seconds.
    first_seconds integer not null,
    first_nanos integer not null check (first_nanos between 0 and 1999999999),
    primary key (printer_id, connection_revision, capability, channel)
) strict, without rowid;
