-- Save recipe evidence with the output revision, never with the temporary job.
ALTER TABLE project_file_revisions ADD COLUMN server_slice jsonb
    CHECK (jsonb_typeof(server_slice) = 'object');
