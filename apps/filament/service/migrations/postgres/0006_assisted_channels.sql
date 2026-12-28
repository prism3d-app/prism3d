-- NULL keeps existing plans on the legacy projection. An ordered plan can
-- attach to a detected start between two inventory timestamp ticks.
alter table dryer_sessions add column ordered_start_submicro integer
    check (ordered_start_submicro between 0 and 999);

-- Pending until the real end is known; only the winning witness survives.
create table assisted_channel_temperatures (
    session_id uuid not null references dryer_sessions(id) on delete cascade,
    revision uuid not null references place_channels(revision),
    observation_id uuid not null,
    observed_seconds bigint not null,
    observed_nanos integer not null check (observed_nanos between 0 and 1999999999),
    celsius float8 not null,
    primary key (session_id, revision, observation_id)
);
create index assisted_channel_peaks on assisted_channel_temperatures (session_id, celsius desc);
