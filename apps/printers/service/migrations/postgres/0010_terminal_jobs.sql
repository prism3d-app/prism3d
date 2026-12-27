-- Terminal outcomes are not print qualifications. Index the existing
-- append-only events, including attempts below the recording threshold.
create table machine_job_streams (
    machine uuid not null,
    binding uuid not null,
    floor bigint not null default 0 check (floor >= 0),
    tail bigint not null default 0 check (tail >= floor),
    primary key (machine, binding)
);

create table machine_job_changes (
    machine uuid not null,
    binding uuid not null,
    position bigint not null check (position > 0),
    version integer not null default 1,
    event_id uuid not null unique references job_events (id),
    job_id uuid not null,
    revision bigint not null check (revision > 0),
    primary key (machine, binding, position),
    foreign key (machine, binding) references machine_job_streams,
    unique (job_id, revision)
);

create function index_terminal_job() returns trigger language plpgsql as $$
declare
    observed record;
    previous_kind text;
    previous_revision bigint;
    next_position bigint;
begin
    select observed_printer_id, observed_binding into strict observed from jobs where id = new.job_id;
    if observed.observed_printer_id is null or observed.observed_binding is null then
        return null;
    end if;
    -- The shared transactional tail, not a sequence, orders concurrent
    -- commits. Take it before resolving a duplicate or correction.
    insert into machine_job_streams (machine, binding)
        values (observed.observed_printer_id, observed.observed_binding)
        on conflict do nothing;
    perform 1 from machine_job_streams
        where machine = observed.observed_printer_id and binding = observed.observed_binding
        for update;
    select e.kind, c.revision into previous_kind, previous_revision
        from machine_job_changes c join job_events e on e.id = c.event_id
        where c.job_id = new.job_id order by c.revision desc limit 1;
    if previous_kind = new.kind then
        return null;
    end if;
    -- A later correction of a pre-cutover job is never an original.
    -- An AFTER trigger can also see other rows in the same batch.
    if previous_revision is null then
        select count(*) into previous_revision from job_events
            where job_id = new.job_id and id not in (select id from batch)
              and kind in ('finished', 'failed', 'stopped');
    end if;
    update machine_job_streams set tail = tail + 1
        where machine = observed.observed_printer_id and binding = observed.observed_binding
        returning tail into strict next_position;
    insert into machine_job_changes (machine, binding, position, event_id, job_id, revision)
        values (observed.observed_printer_id, observed.observed_binding, next_position,
                new.id, new.job_id, previous_revision + 1);
    return null;
end
$$;
create trigger terminal_job after insert on job_events referencing new table as batch for each row
    when (new.kind in ('finished', 'failed', 'stopped')) execute function index_terminal_job();

-- Corrections must append. Never change what an existing revision means.
create function refuse_terminal_edit() returns trigger language plpgsql as $$
begin
    raise exception 'terminal observations are immutable';
end
$$;
create trigger immutable_terminal before update of id, job_id, kind, occurred_at on job_events
    for each row when (old.kind in ('finished', 'failed', 'stopped')
                    or new.kind in ('finished', 'failed', 'stopped'))
    execute function refuse_terminal_edit();
