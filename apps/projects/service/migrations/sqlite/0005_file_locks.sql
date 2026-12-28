-- One editing session holds a file at a time. A row past its time holds nothing,
-- and the next session replaces it.
create table project_file_locks (
    file_id blob not null primary key references project_files(id) on delete cascade check (length(file_id) = 16),
    session_id blob not null check (length(session_id) = 16),
    profile_id blob not null check (length(profile_id) = 16),
    expires_at text not null
) strict;
