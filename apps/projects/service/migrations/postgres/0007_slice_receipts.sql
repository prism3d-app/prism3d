-- Opaque replay evidence, not references into the temporary Slicer database.
ALTER TABLE project_file_revisions ADD COLUMN slice_job_id UUID;
ALTER TABLE project_file_revisions ADD COLUMN slice_plate_id UUID
    CHECK ((slice_job_id IS NULL) = (slice_plate_id IS NULL));
