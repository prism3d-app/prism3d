create table project_notes (
    id blob not null primary key check (length(id) = 16),
    project_id blob not null references projects(id) on delete cascade check (length(project_id) = 16),
    author_profile_id blob not null check (length(author_profile_id) = 16),
    text text not null,
    visibility text not null default 'personal' check (visibility in ('personal', 'workspace')),
    created_at text not null
) strict;

create index project_notes_project_created_id on project_notes(project_id, created_at, id);
