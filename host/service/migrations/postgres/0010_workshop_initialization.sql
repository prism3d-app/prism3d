-- A missing record is not evidence of a fresh installation.
create table workshop_initialization (
    singleton integer primary key check (singleton = 1),
    initialized boolean not null
);
insert into workshop_initialization values (1, exists (select 1 from profiles));

-- All enrollment paths insert the profile in the credential transaction.
-- A rollback undoes this transition; subsequent roster changes never do.
create function remember_first_profile() returns trigger language plpgsql as $$
begin
    update public.workshop_initialization set initialized = true where not initialized;
    return new;
end;
$$;
create trigger remember_first_profile after insert on profiles
    for each row execute function remember_first_profile();

-- Reject inconsistent stores and never treat Supervisor ingress as local.
create view workshop_local_state as
select initialized from workshop_initialization
where (initialized or not exists (select 1 from profiles))
  and not exists (select 1 from home_assistant_connection where url = 'supervisor');

create or replace view workshop_joinable_codes as
select c.id, c.code_hash from join_codes c cross join workshop_local_state s where
    (c.kind = 'setup' and not s.initialized)
    or (s.initialized and c.expires_at > clock_timestamp() and (
        c.kind = 'admin_recovery' or (c.kind = 'invite' and exists (
            select 1 from profiles where id = c.created_by and workshop_role = 'admin' and not suspended
        ))
    ));
