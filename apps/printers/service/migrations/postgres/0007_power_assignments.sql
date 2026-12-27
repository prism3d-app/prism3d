-- Never infer device identities from legacy Home Assistant entity names.
-- Keep exact observation interval boundaries even on same-channel rebinds.
create table printer_power_assignments (
    revision uuid primary key,
    printer_id uuid not null references printers (id) on delete cascade,
    connection_revision uuid not null,
    capability text not null check (capability in ('power', 'energy', 'switch')),
    source_id uuid not null,
    generation uuid not null,
    device_id uuid not null,
    channel_id uuid not null,
    from_ns bigint not null,
    until_ns bigint check (until_ns > from_ns)
);
create unique index printer_power_current on printer_power_assignments (printer_id, capability)
    where until_ns is null;
create unique index printer_power_outlet on printer_power_assignments (source_id, generation, device_id, channel_id)
    where until_ns is null and capability = 'switch';
create index printer_power_source on printer_power_assignments (source_id) where until_ns is null;
