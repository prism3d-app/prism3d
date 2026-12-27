-- An explicit device selection, never a translation of an entity name.
create table place_channels (
    revision uuid primary key,
    place_id uuid not null references places(id) on delete cascade,
    role text not null check (role in ('humidity', 'temperature', 'power', 'energy')),
    source_id uuid not null,
    generation uuid not null,
    device_id uuid not null,
    channel_id uuid not null,
    assigned_at timestamptz not null,
    retired_at timestamptz check (retired_at > assigned_at)
);
create unique index current_place_role on place_channels(place_id, role) where retired_at is null;
create index place_channel_source on place_channels(source_id, generation) where retired_at is null;

alter table dryer_settings add column ordered_inputs boolean not null default false;
alter table dryer_settings add column input_cursor jsonb;
alter table dryer_settings add column input_review boolean not null default false;
