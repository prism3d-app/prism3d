-- An explicit device selection, never a translation of an entity name.
create table place_channels (
    revision blob primary key check (length(revision) = 16),
    place_id blob not null references places(id) on delete cascade,
    role text not null check (role in ('humidity', 'temperature', 'power', 'energy')),
    source_id blob not null check (length(source_id) = 16),
    generation blob not null check (length(generation) = 16),
    device_id blob not null check (length(device_id) = 16),
    channel_id blob not null check (length(channel_id) = 16),
    assigned_at text not null,
    retired_at text check (retired_at > assigned_at)
) strict;
create unique index current_place_role on place_channels(place_id, role) where retired_at is null;
create index place_channel_source on place_channels(source_id, generation) where retired_at is null;

alter table dryer_settings add column ordered_inputs integer not null default 0 check (ordered_inputs in (0, 1));
alter table dryer_settings add column input_cursor text check (input_cursor is null or json_valid(input_cursor));
alter table dryer_settings add column input_review integer not null default 0 check (input_review in (0, 1));
