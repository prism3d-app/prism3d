alter table projects
    add column stage text check (stage in ('idea', 'design', 'preparing', 'testing', 'ready'));
alter table projects
    add column priority text not null default 'normal' check (priority in ('low', 'normal', 'high'));
alter table projects
    add column status text not null default 'active' check (status in ('active', 'set_aside', 'completed'));
