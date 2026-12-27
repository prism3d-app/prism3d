-- Index the same append-only events as PostgreSQL. The SQLite writer
-- reservation serializes duplicate checks and tail allocation with commit.
create table machine_job_streams (
    machine blob not null check (length(machine) = 16),
    binding blob not null check (length(binding) = 16),
    floor integer not null default 0 check (floor >= 0),
    tail integer not null default 0 check (tail >= floor),
    primary key (machine, binding)
) strict, without rowid;

create table machine_job_changes (
    machine blob not null,
    binding blob not null,
    position integer not null check (position > 0),
    version integer not null default 1,
    event_id blob not null unique references job_events (id),
    job_id blob not null check (length(job_id) = 16),
    revision integer not null check (revision > 0),
    primary key (machine, binding, position),
    foreign key (machine, binding) references machine_job_streams,
    unique (job_id, revision)
) strict, without rowid;

create trigger terminal_job after insert on job_events
when new.kind in ('finished', 'failed', 'stopped')
    and exists (select 1 from jobs where id = new.job_id
                and observed_printer_id is not null and observed_binding is not null)
    and new.kind is not (
        select e.kind from machine_job_changes c join job_events e on e.id = c.event_id
        where c.job_id = new.job_id order by c.revision desc limit 1
    )
begin
    insert into machine_job_streams (machine, binding, tail)
        select observed_printer_id, observed_binding, 1 from jobs where id = new.job_id
        on conflict (machine, binding) do update set tail = tail + 1;
    -- A later correction of a pre-cutover job is never an original.
    insert into machine_job_changes (machine, binding, position, event_id, job_id, revision)
        select s.machine, s.binding, s.tail, new.id, new.job_id, 1 + coalesce(
            (select max(revision) from machine_job_changes where job_id = new.job_id),
            (select count(*) from job_events where job_id = new.job_id and id <> new.id
             and kind in ('finished', 'failed', 'stopped')))
        from jobs j join machine_job_streams s
            on s.machine = j.observed_printer_id and s.binding = j.observed_binding
        where j.id = new.job_id;
end;

create trigger immutable_terminal before update of id, job_id, kind, occurred_at on job_events
when old.kind in ('finished', 'failed', 'stopped') or new.kind in ('finished', 'failed', 'stopped')
begin
    select raise(abort, 'terminal observations are immutable');
end;
