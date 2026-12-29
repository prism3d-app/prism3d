-- Save recipe evidence with the output revision, never with the temporary job.
ALTER TABLE project_file_revisions ADD COLUMN server_slice text
    CHECK (json_valid(server_slice) AND json_type(server_slice) = 'object' OR server_slice IS NULL);
