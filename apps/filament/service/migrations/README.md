# Filament service migrations

Bundled, standalone, and Supervisor ingress use the same Filament owner
startup and migration rules. `PRISM3D_FILAMENT_DATABASE_URL` selects PostgreSQL
when set to a URL. Without it, Filament opens `filament.sqlite3` in its working
directory; set `PRISM3D_FILAMENT_SQLITE_PATH` to use another file. A failure to
open or migrate the selected backend stops startup instead of trying the other.
An empty URL is invalid. To omit Filament from the Workshop, set
`FILAMENT_PROFILE=without_filament`. The Workshop then skips the inventory
database entirely.

SQLite uses WAL on a local persistent filesystem with one owning process.
New database files are private to the process user on Unix; keep an existing
file and its WAL sidecars in a private data directory as well.
SQLx records only Filament's migrations in that database's `_sqlx_migrations`.
The [Host owner](../../../../host/service/migrations/README.md) independently
selects the database for sign-in, personal AI settings and Home Assistant
source configuration. The read-only catalog is a separate database and does
not determine the owner engine.

The baseline creates inventory, places, labels and tags, integration clients,
the drying detector and its history, and Filament's Machines projections and
usage ledger. Machine, job and Home Assistant source IDs are references to
records held by other owners, not foreign keys. The place sensor projection
keeps only measurements for the bindings Filament owns. It has no Host
credential or source table.

The [PostgreSQL](postgres/0001_filament.sql) and [SQLite](sqlite/0001_filament.sql)
histories use the same migration versions. The PostgreSQL baseline keeps its
original bytes and checksum. The new SQLite baseline requires an empty file,
not a prior database or an import from PostgreSQL. Add a numbered migration in
both histories rather than editing an applied migration. See
[ADR 0007](../../../../docs/adr/0007-schema-migrations.md).

Version 2 replaces the [PostgreSQL trigger helper](postgres/0002_pending_notices.sql)
without changing which records cause invalidations. [SQLite](sqlite/0002_pending_notices.sql)
already has the pending table. On both engines only the Filament process drains
`filament_notices`. These rows are temporary browser and WebSocket hints, not
inventory history. Startup discards them before accepting subscribers.

Version 3 adds [place channel assignments](postgres/0003_place_channels.sql)
and the detector's input mode, checkpoint and review flag on
[both engines](sqlite/0003_place_channels.sql). Existing settings keep the
local inbox. The migration does not guess device or channel IDs from entity
names, enable a provider or start another worker.

Version 4 preserves [detector boundaries](postgres/0004_detector_edges.sql)
at observation precision on [both engines](sqlite/0004_detector_edges.sql).
The existing inventory timestamps keep microsecond precision. Earlier
sessions remain in history but cannot supply a verified archive interval.

Version 5 adds the [dryer completion journal](postgres/0005_dryer_completions.sql)
on [both engines](sqlite/0005_dryer_completions.sql). Session inserts and
edits append in the same transaction. Older completed sessions have a
revision basis, not replay positions: their next edit is a correction.
Keep the stream bounds, session versions and retained records together.
In a stopped PostgreSQL logical restore, suppress `create_dryer_stream` and
`record_dryer_completion` while loading the matching image, then re-enable
both before committing. Restore the captured inventory identity and journal
instead of generating positions in import order. See the
[disposable restore test](../../../../crates/prism3d/tests/drying_archives/restore.rs).

Version 6 adds [assisted temperature evidence](postgres/0006_assisted_channels.sql)
on [both engines](sqlite/0006_assisted_channels.sql). Existing timers keep
their local inbox; no entity, earlier peak or legacy assignment becomes a
channel witness. Include `assisted_channel_temperatures` after `dryer_sessions`
and `place_channels` in a logical restore. Keep retired assignments with their
evidence. A binary that knows only versions 1–5 cannot reopen this database;
see the [rollback boundary](../../../../deploy/alpha/deployment.md#upgrade-and-restore).

Version 7 adds optional retained material evidence to `spool_prints` on
[PostgreSQL](postgres/0007_print_material.sql) and [SQLite](sqlite/0007_print_material.sql).
Older usage records stay unknown; the migration does not infer their material
from current stock or the currently installed catalog.

Back up inventory independently of the Host. Keep pending samples, detector
state and drying history together when backing up or restoring the Filament
database. Never delete migration history to force a downgrade.
