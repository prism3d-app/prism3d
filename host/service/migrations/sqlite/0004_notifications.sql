create table notification_destinations (
    id blob primary key check (length(id) = 16),
    revision blob not null check (length(revision) = 16),
    name text not null,
    enabled integer not null check (enabled in (0, 1)),
    sealed_ntfy blob,
    source_revision blob check (length(source_revision) = 16),
    notify_service text,
    check ((sealed_ntfy is not null and source_revision is null and notify_service is null)
        or (sealed_ntfy is null and source_revision is not null))
) strict, without rowid;

-- Charged in the same transaction as the first claim for an action.
create table notification_ledger (
    singleton integer primary key check (singleton = 1),
    claimed integer not null check (claimed >= 0)
) strict, without rowid;
insert into notification_ledger values (1, 0);

-- Deliberately no destination FK: removing a target must not erase evidence.
create table notification_receipts (
    caller text not null,
    action_id blob not null check (length(action_id) = 16),
    destination_id blob not null check (length(destination_id) = 16),
    revision blob not null check (length(revision) = 16),
    outcome text not null check (outcome in ('uncertain', 'failed', 'delivered')),
    primary key (caller, action_id, destination_id)
) strict, without rowid;
