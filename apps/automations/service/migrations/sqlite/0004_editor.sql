-- Only an unresolved receipt can pin a deleted identity.
ALTER TABLE automation_rules ADD COLUMN deleted BOOLEAN NOT NULL DEFAULT FALSE;
