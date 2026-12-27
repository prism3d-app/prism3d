-- Never infer device identities from legacy Home Assistant entity names.
-- Keep exact observation interval boundaries even on same-channel rebinds.
create table printer_power_assignments (
    revision blob primary key check (length(revision) = 16),
    printer_id blob not null references printers (id) on delete cascade check (length(printer_id) = 16),
    connection_revision blob not null check (length(connection_revision) = 16),
    capability text not null check (capability in ('power', 'energy', 'switch')),
    source_id blob not null check (length(source_id) = 16),
    generation blob not null check (length(generation) = 16),
    device_id blob not null check (length(device_id) = 16),
    channel_id blob not null check (length(channel_id) = 16),
    from_ns integer not null,
    until_ns integer check (until_ns > from_ns)
) strict, without rowid;
create unique index printer_power_current on printer_power_assignments (printer_id, capability)
    where until_ns is null;
create unique index printer_power_outlet on printer_power_assignments (source_id, generation, device_id, channel_id)
    where until_ns is null and capability = 'switch';
create index printer_power_source on printer_power_assignments (source_id) where until_ns is null;
