-- One compare-and-swap token protects the active policy and sampler.
create table capture_policy (
    singleton integer primary key check (singleton = 1),
    epoch bigint not null check (epoch >= 0),
    configuration text,
    applied_seconds bigint,
    applied_nanos integer check (applied_nanos between 0 and 1999999999),
    check ((configuration is null) = (applied_seconds is null)),
    check ((configuration is null) = (applied_nanos is null))
);
insert into capture_policy (singleton, epoch) values (1, 0);

-- Control boundaries exist even when no observation has ever been retained.
create table capture_windows (
    source uuid not null,
    generation uuid not null,
    device uuid not null,
    capability text not null check (capability in ('temperature','humidity','fan','power','energy')),
    channel uuid not null,
    observed_seconds bigint not null,
    nanos integer not null check (nanos between 0 and 1999999999),
    -- NULL is unverified coverage across a recorder restart, not policy off.
    graph boolean,
    detector boolean not null,
    archive boolean not null,
    pre_event boolean not null,
    foreign key (source, generation) references observation_sources(source, generation),
    primary key (source, generation, device, capability, channel, observed_seconds, nanos)
);

-- Existing v1 inputs served both graph and ordered recovery. New writes
-- must explicitly select their destinations. Pre-event-only data is volatile.
alter table observations add column graph boolean not null default true;
alter table observations add column detector boolean not null default true;
alter table observations add column archive boolean not null default false;
alter table observations add constraint selected_purpose check (graph or detector or archive);
