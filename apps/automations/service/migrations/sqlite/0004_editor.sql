-- Only an unresolved receipt can pin a deleted identity.
ALTER TABLE automation_rules ADD COLUMN deleted BOOLEAN NOT NULL DEFAULT FALSE;
-- A producer may still have this UUID registered after receipt settlement.
CREATE TABLE automation_retired (id BLOB PRIMARY KEY NOT NULL);
