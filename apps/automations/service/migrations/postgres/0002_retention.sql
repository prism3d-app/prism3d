-- An unresolved action pins its enabling revision even after history rotates.
ALTER TABLE automation_actions ADD COLUMN pending_revision UUID
    REFERENCES automation_revisions(revision);
UPDATE automation_actions
SET pending_revision = (document::json ->> 'revision')::uuid
WHERE document::json -> 'delivery' ->> 'outcome' = 'Uncertain';
CREATE INDEX automation_actions_rule ON automation_actions(rule, pending_revision);
CREATE INDEX automation_actions_pending ON automation_actions(action) WHERE pending_revision IS NOT NULL;
CREATE INDEX automation_actions_revision ON automation_actions(pending_revision);
CREATE INDEX automation_revisions_rule ON automation_revisions(rule);
CREATE INDEX automation_revisions_previous ON automation_revisions(previous);
