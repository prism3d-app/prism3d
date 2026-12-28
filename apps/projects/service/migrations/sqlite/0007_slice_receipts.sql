-- Opaque replay evidence, not references into the temporary Slicer database.
ALTER TABLE project_file_revisions ADD COLUMN slice_job_id BLOB CHECK (length(slice_job_id) = 16);
ALTER TABLE project_file_revisions ADD COLUMN slice_plate_id BLOB
    CHECK (length(slice_plate_id) = 16 AND (slice_job_id IS NULL) = (slice_plate_id IS NULL));
