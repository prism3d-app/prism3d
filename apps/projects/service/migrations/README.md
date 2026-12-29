# Projects migrations

Bundled and standalone Projects use the same SQLx migration history for their
selected engine in a dedicated Projects database. Do not point Projects at
another owner's database. Startup must apply pending migrations before
listening and fail if a migration fails.

| Version | PostgreSQL | SQLite |
| --- | --- | --- |
| `0001` Projects baseline | [SQL](postgres/0001_projects.sql) | [SQL](sqlite/0001_projects.sql) |
| `0002` Managed object and destination references | [SQL](postgres/0002_managed_library_objects.sql) | [SQL](sqlite/0002_managed_library_objects.sql) |
| `0003` Whole-project tier approvals and move receipts | [SQL](postgres/0003_project_tiering.sql) | [SQL](sqlite/0003_project_tiering.sql) |
| `0004` Shared Library | [SQL](postgres/0004_shared_library.sql) | [SQL](sqlite/0004_shared_library.sql) |
| `0005` File locks | [SQL](postgres/0005_file_locks.sql) | [SQL](sqlite/0005_file_locks.sql) |
| `0006` Library ideas and saved links | [SQL](postgres/0006_library_starters.sql) | [SQL](sqlite/0006_library_starters.sql) |
| `0007` Bind explicit slice saves to the original job and plate | [SQL](postgres/0007_slice_receipts.sql) | [SQL](sqlite/0007_slice_receipts.sql) |
| `0008` Shared Library project organization | [SQL](postgres/0008_project_organization.sql) | [SQL](sqlite/0008_project_organization.sql) |
| `0009` Track changes to Library project organization | [SQL](postgres/0009_project_recency.sql) | [SQL](sqlite/0009_project_recency.sql) |
| `0010` Project notes | [SQL](postgres/0010_project_notes.sql) | [SQL](sqlite/0010_project_notes.sql) |
| `0011` Immutable server slice recipes | [SQL](postgres/0011_server_slice_metadata.sql) | [SQL](sqlite/0011_server_slice_metadata.sql) |

The moved PostgreSQL files retain their bytes, checksums and
`public._sqlx_migrations` history. The SQLite history starts with an empty
database file; it is not an import from PostgreSQL or an upgrade of a
pre-Milestone 1 database. `0001` initializes the Projects storage settings
and, on SQLite, the Discover check-attempt counter. `0002` adds the local
references and journals for managed storage. On a fresh release start, Projects
records the installed Storage catalog's identity and selects its enrolled
default root. `0003` starts with no approved moves. Each `project_tier_moves`
row binds a writer's selection to a Storage assignment revision. Its
`project_tier_inputs` protect resumable copies until switch, replacement or
withdrawal. Migrations do not read, move or write file bytes.

Shared Library is fresh-only in alpha. `0004` takes a write lock before
checking for legacy project rows. If any exist, startup refuses activation
before listening; that migration does not change the schema, its SQLx history,
or the data. Keep the previous release with its original database and files,
or configure the new release with a fresh Projects database. There is no
opt-in to share an existing Library.

If there are no project rows, `0004` removes per-project membership and
rebuilds the Library and Designs list views. Existing My Designs entries and
receipts stay private and unchanged; nothing is copied to the Library.
The unused revision-attribution view is removed, while credit records and
private usage-review evidence stay in their original tables.

`0006` adds `project_starters` and includes those projects in `project_library`
without a revision. It preserves existing Library projects and receipts and
does not move private designs into Library.

`0008` adds Stage, Priority and Status to `projects`, independent of files and
revisions. Existing and new shared Library projects default to no stage, normal
priority and active status. No private design data is copied.

`0009` adds a nullable `organization_updated_at` to `projects`. Only a change
to Stage, Priority or Status stamps it. The migration does not backfill it or
alter any creation or revision times. Existing projects sort by their creation
and saved revisions until their organization changes.

`0010` adds an empty `project_notes` table without changing existing projects
or converting private design notes or Resume data. Notes default to `personal`
visibility, use an opaque author profile ID, and are deleted with their project.
The application supplies `created_at`; there is no database timestamp default.

`0011` lets Projects store the recipe for a saved server slice with its revision.
It records the original Library source separately from the prepared plate digest;
the prepared geometry can include unsaved edits. Existing save receipts have no
recipe to backfill and still resolve to their original revision.

SQLite connections must enable foreign keys and register the `projects_fold`
collation used by the case-insensitive location, model and snapshot name
indexes. SQLite UUIDs are 16-byte BLOBs, booleans are `0` or `1`, and JSON
values, including Discover engines and artifact retention reasons, are text.
Store times as UTC text in `YYYY-MM-DDTHH:MM:SS.ffffffZ` format so indexed time
ordering and retention comparisons agree. Foreign keys remain immediate.
SQLite checks design slot uniqueness immediately: reorder through disjoint
temporary positions within the same write transaction.

Profile and workflow IDs are opaque to Projects. All foreign keys resolve within
the Projects database. The database stores project organization and notes,
immutable revision and artifact metadata, import receipts, snapshots, storage
bindings and retention references. File bytes and working directories stay at
their storage destinations. Back up the database, its matching Storage catalog,
and the files, including working directories that can contain unsaved edits.
Use a consistent SQLite backup that includes committed WAL changes. Keep
deployment and encryption keys separate from database backups.

Add a numbered migration to both histories instead of editing an applied file.
When adding or removing a relation, update the snapshot table list and the
owner check in [`database/migrations.rs`](../src/database/migrations.rs).
Snapshots enumerate only current tables. The owner check runs before
migrations, so also admit legacy names needed to apply or safely refuse a
pending migration.
See [ADR 0007](../../../../docs/adr/0007-schema-migrations.md).
