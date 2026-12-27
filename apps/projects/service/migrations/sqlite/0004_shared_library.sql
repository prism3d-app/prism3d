-- Acquire the database write lock before checking for projects. SQLx rolls
-- back this guard table along with the rest of the migration on failure.
create table project_shared_library_guard (
    empty integer not null constraint shared_library_requires_empty_projects check (empty = 1)
) strict;
insert into project_shared_library_guard values (not exists (select 1 from projects));
drop table project_shared_library_guard;

drop view project_library;
drop view project_design_list;
drop view project_revision_attribution;
drop table project_members;

create view project_library as
select p.id, p.title, p.created_at, f.file_name, r.id as revision_id,
       r.source_url, r.creator, r.license, r.manifest, r.manifest_sha256,
       receipt.profile_id as importing_profile_id, receipt.import_id,
       p.location_id, location.name as location_name, true as can_move,
       p.location_revision
from project_imports receipt
join project_file_revisions r on r.id = receipt.revision_id
join project_files f on f.id = r.file_id
join projects p on p.id = f.project_id
join project_storage_locations location on location.id = p.location_id;

-- The caller still scopes this private list by profile. The view only checks
-- whether the target exists and belongs to the linked project.
create view project_design_list as
select d.*,
       d.project_id is null or (
           p.id is not null
           and (d.model_id is null or model.id is not null)
           and (d.snapshot_id is null or snapshot.id is not null)
           and (d.revision_id is null or file.id is not null)
       ) as available
from project_designs d
left join projects p on p.id = d.project_id
left join project_models model on model.project_id = p.id and model.id = d.model_id
left join project_snapshots snapshot on snapshot.project_id = p.id and snapshot.id = d.snapshot_id
left join project_file_revisions r on r.id = d.revision_id
left join project_files file on file.project_id = p.id and file.id = r.file_id;
