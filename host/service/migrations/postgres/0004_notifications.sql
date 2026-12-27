create table notification_destinations (
    id uuid primary key,
    revision uuid not null,
    name text not null,
    enabled boolean not null,
    sealed_ntfy bytea,
    source_revision uuid,
    notify_service text,
    check ((sealed_ntfy is not null and source_revision is null and notify_service is null)
        or (sealed_ntfy is null and source_revision is not null))
);

-- Charged in the same transaction as the first claim for an action.
create table notification_ledger (
    singleton integer primary key check (singleton = 1),
    claimed bigint not null check (claimed >= 0)
);
insert into notification_ledger values (1, 0);

-- Deliberately no destination FK: removing a target must not erase evidence.
create table notification_receipts (
    caller text not null,
    action_id uuid not null,
    destination_id uuid not null,
    revision uuid not null,
    outcome text not null check (outcome in ('uncertain', 'failed', 'delivered')),
    primary key (caller, action_id, destination_id)
);
