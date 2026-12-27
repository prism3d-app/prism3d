-- Active episodes outlive a worker restart. Keep a separate comparison token
-- so a late probe cannot reopen an episode after an intervening recovery.
alter table storage_locations add column warning_revision uuid;
alter table storage_locations add column low_space_action uuid;
alter table storage_locations add column unavailable_action uuid;
