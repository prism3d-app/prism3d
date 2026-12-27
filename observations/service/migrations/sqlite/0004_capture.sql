-- One compare-and-swap token protects the active policy and sampler.
create table capture_policy (
    singleton integer primary key check (singleton = 1),
    epoch integer not null check (epoch >= 0),
    configuration text,
    applied_seconds integer,
    applied_nanos integer check (applied_nanos between 0 and 1999999999),
    check ((configuration is null) = (applied_seconds is null)),
    check ((configuration is null) = (applied_nanos is null))
) strict;
insert into capture_policy (singleton, epoch) values (1, 0);

-- Control boundaries exist even when no observation has ever been retained.
create table capture_windows (
    source blob not null,
    generation blob not null,
    device blob not null check (length(device) = 16),
    capability text not null check (capability in ('temperature','humidity','fan','power','energy')),
    channel blob not null check (length(channel) = 16),
    observed_seconds integer not null,
    nanos integer not null check (nanos between 0 and 1999999999),
    -- NULL is unverified coverage across a recorder restart, not policy off.
    graph integer check (graph in (0, 1)),
    detector integer not null check (detector in (0, 1)),
    archive integer not null check (archive in (0, 1)),
    pre_event integer not null check (pre_event in (0, 1)),
    foreign key (source, generation) references observation_sources(source, generation),
    primary key (source, generation, device, capability, channel, observed_seconds, nanos)
) strict, without rowid;

-- Existing v1 inputs served both graph and ordered recovery. New writes
-- must explicitly select their destinations. Pre-event-only data is volatile.
alter table observations add column graph integer not null default 1 check (graph in (0, 1));
alter table observations add column detector integer not null default 1 check (detector in (0, 1));
alter table observations add column archive integer not null default 0
    check (archive in (0, 1)) check (graph or detector or archive);
