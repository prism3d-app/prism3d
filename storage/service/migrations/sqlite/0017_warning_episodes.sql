-- Active episodes outlive a worker restart. Keep a separate comparison token
-- so a late probe cannot reopen an episode after an intervening recovery.
alter table storage_locations add column warning_revision blob
    check (warning_revision is null or length(warning_revision) = 16);
alter table storage_locations add column low_space_action blob
    check (low_space_action is null or length(low_space_action) = 16);
alter table storage_locations add column unavailable_action blob
    check (unavailable_action is null or length(unavailable_action) = 16);
