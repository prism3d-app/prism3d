-- Old generations have no complete record of registration. Never infer one
-- from graph expiry rows, even if the recorder registers again after upgrade.
alter table observation_sources add column tracks_bindings integer not null default 0
    check (tracks_bindings in (0, 1));
alter table graph_retention add column registered integer not null default 0
    check (registered in (0, 1));
create index graph_consumers on graph_retention(source, generation, device, capability, channel);

-- Only retired generations can have intentional holes. Keep the original
-- high water mark and positions, including those of pending detector inputs.
alter table observation_series add column released_seconds integer;
alter table observation_series add column released_nanos integer
    check (released_nanos between 0 and 1999999999)
    check ((released_seconds is null) = (released_nanos is null));
alter table observation_series add column reclaimed integer not null default 0
    check (reclaimed between 0 and tail)
    check (reclaimed = 0 or released_seconds is not null);

-- Skip protected inputs without scanning them on each bounded sweep.
create index observation_disposable on observations(series_id, observed_seconds, nanos, position)
    where graph and not detector and not archive;
