create table project_notes (
    id uuid primary key,
    project_id uuid not null references projects(id) on delete cascade,
    author_profile_id uuid not null,
    text text not null,
    visibility text not null default 'personal' check (visibility in ('personal', 'workspace')),
    created_at timestamptz not null
);

create index project_notes_project_created_id on project_notes(project_id, created_at, id);
