-- One editing session holds a file at a time. A row past its time holds nothing,
-- and the next session replaces it.
create table project_file_locks (
    file_id uuid primary key references project_files(id) on delete cascade,
    session_id uuid not null,
    profile_id uuid not null,
    expires_at timestamptz not null
);
