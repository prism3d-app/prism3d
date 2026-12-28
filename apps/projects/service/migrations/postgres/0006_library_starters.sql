create table project_starters (
    project_id uuid primary key references projects(id) on delete cascade,
    source_url text,
    creator text,
    license text,
    -- Snapshot forks retain the summary, but do not replay the original start.
    profile_id uuid,
    start_id uuid,
    intent_sha256 bytea,
    unique (profile_id, start_id),
    check (num_nonnulls(profile_id, start_id, intent_sha256) in (0, 3)),
    check (length(intent_sha256) = 32)
);

create or replace view project_library as
select p.id, p.title, p.created_at, f.file_name, r.id as revision_id,
       r.source_url, r.creator, r.license, r.manifest, r.manifest_sha256,
       receipt.profile_id as importing_profile_id, receipt.import_id,
       p.location_id, location.name as location_name, true as can_move,
       p.location_revision
from project_imports receipt
join project_file_revisions r on r.id = receipt.revision_id
join project_files f on f.id = r.file_id
join projects p on p.id = f.project_id
join project_storage_locations location on location.id = p.location_id
union all
select p.id, p.title, p.created_at, null, null,
       starter.source_url, starter.creator, starter.license, null, null,
       null, null, p.location_id, location.name, true, p.location_revision
from project_starters starter
join projects p on p.id = starter.project_id
join project_storage_locations location on location.id = p.location_id;
