# Host owner database

The Host in the Workshop, standalone Filament and Supervisor ingress uses the
same owner schema. If `DATABASE_URL` is absent, Host opens `host.sqlite3` in
the working directory (override with `PRISM3D_HOST_SQLITE_PATH`). An explicitly
configured `DATABASE_URL` opts in to PostgreSQL. Empty, malformed, unreachable
or mismatched PostgreSQL settings are not permission to open SQLite. A failed
open or migration stops startup. The deployment permissions command uses the
same selection but requires an existing, migrated local-sign-in Host; it does
not create a database or accept a Supervisor Host.

The [Compose and Helm packages](../../../deploy/alpha/deployment.md#database-selection)
default to a persistent SQLite file per installed owner. Host selects its
engine independently: opting another owner into PostgreSQL does not change
where Host stores sign-in and settings.

The [PostgreSQL](postgres/0001_host.sql) and [SQLite](sqlite/0001_host.sql)
histories are paired under the same SQLx migration versions and have separate
checksums. Start both engines with empty databases for the
[current role contract](../../../docs/development/workshop-permissions.md#one-profile-contract).
Do not reuse an app's database, copy SQLx history between engines,
import pre-Milestone 1 state or convert an existing installation in place.

The owner image contains profiles (`admin` or `user`) and their external Machines
grants, login attempts, sign-in links and passkeys, enrollment/recovery
records, Host AI providers and sealed settings, and Home Assistant source
identity, revision and manual credentials. Supervisor credentials are supplied
at runtime, not copied into the database. The paired `0002_release_updates`
migrations add the local release-check consent, its revision and the last
successful comparison. No row means checks are off. The stored result is
specific to a product and installed version; it is never a source of update
authority. Opting out removes the row. Machines device configuration and
grants to equipment, Filament
inventory and bindings, Projects data, and the Production queue are not in
this image and remain independently migrated.

The paired `0003_installation_snapshots` migrations add the private request
journal. The record includes the release roster, the original build and, while
ready, the complete v1 inventory. It contains no grants or image bytes.
Treat every journal row in a restored image as historical, not a fresh
authorization, an active handoff or proof of completed cleanup.

`0004_notifications` adds [shared destinations and receipts](../../../docs/development/module-contracts.md#host-notification-delivery-v1).
Host seals ntfy settings to their destination ID with the settings key.
Adopting a replacement key explicitly forgets unreadable ntfy destinations
in the same transaction as AI credential cleanup. Removing a destination
does not delete its receipts. They retain only the caller, action ID,
destination ID and revision, and outcome. Keep this evidence across normal
restarts; after a divergent restore do not infer that a missing receipt
means a send never happened. Reconcile with the calling owners before
resuming dispatch. `notification_ledger` counts distinct claims and is
captured with the receipts. The 36,864-claim ceiling includes 16,384
identities each for Machines and Storage and 4,096 for Automations. This
changes admission, not the schema or image format. Existing outcomes and
counts are preserved, including evidence above a caller's allocation. At
either limit Host refuses new actions rather than forgetting old evidence.
The Host image still has a 64 MiB export cap; the ledger cap does not bound
the size of other settings. Do not reset the counter or delete receipts.

`0005_browser_sessions` adds the Host's per-browser session store. Session
secrets are never persisted, only their digests. The release issues only
opaque browser cookies for this store. Snapshot capture keeps the migration
and schema but excludes all
session rows: PostgreSQL does not export them, and the private SQLite copy
is cleared and rebuilt before it is published. Restore therefore cannot
revive a browser session from the image.

`0006_hosted_sign_in` adds hosted identity links and short-lived approval
intents and terminal receipts on the Workshop side. A hosted link belongs to a
broker registration and maps an issuer and subject to a local profile. It is
independent of directly configured provider links and is removed when its
profile is deleted. Host images keep hosted links with their profiles. They keep
the approval outcome schema but exclude its rows on both engines, so a restored
image does not carry forward pending, completed or cancelled requests.

`0007_saved_stores` adds the installation's Stores directory, including the
archived rows. No app database references it. Host images retain the directory;
normal reads exclude archived rows, and no restore action is exposed in Settings.

`0008_hosted_link_cutoffs` records when a disconnect, grant change, recovery
or removal retired earlier approvals. It keys the time by a digest of the exact
broker registration, issuer and subject, without storing profile or Admin data.
Host images keep the cutoff schema but exclude its rows on both engines.

`0009_hosted_link_provider` stores the verified Google or GitHub label on a
local link. Existing links keep their access and start without a label; the
next successful hosted sign-in can fill it in. Host images retain the label.

`0010_workshop_initialization` records whether the Host has had a profile.
The migration seeds one row, taking account of any profiles already present.
The first profile insert sets the marker in the same transaction, whether
enrollment is local, with a configured provider or with hosted approval.
Deleting or suspending profiles never clears it. The local state view returns
no row for a missing marker, a fresh marker alongside an existing profile,
or a Supervisor source. Those states cannot issue or redeem a local setup
or operator recovery code.

Both Host image formats retain `workshop_initialization`. Restore its exact
singleton in place of the migration seed **before** loading profiles; do not
recompute it from profile rows. Verify the source and timeline: an image
from before setup cannot prove whether a later enrollment committed elsewhere.

`0011_browser_pairing` adds local [browser approval requests](../../../docs/development/workshop-sessions.md#host-pairing-records)
and short-lived attempt counters. Both image formats keep the schema but
exclude every row of `browser_pairings` and `browser_pairing_limits`. A
restored workshop cannot resume an earlier request or its approval.

## Recovery handoff

- **[#622](https://github.com/prism3d-app/prism3d/issues/622):** the
  [Host adapter](../../../docs/development/snapshots-v1.md#host-adapter)
  registers Host once. The [shared image adapter](../../../docs/development/snapshots-v1.md#image-version-1)
  checks the SQLx history and
  exports a SQLite online backup or a PostgreSQL logical image from one
  read-only repeatable-read transaction. The latter is JSON Lines, one
  `[table, row]` per record in migration dependency order, including migration
  history. Use PostgreSQL's record types from those exact migrations to
  interpret values, not a generic JSON import or `pg_restore`. Empty tables
  contribute no lines. Review the exporter table list on every migration.
  Staging prepends a private image ID; only the subsequent logical bytes are
  copied and hashed. Host caps an image at 64 MiB and refuses larger exports.
  Host owns no managed references today. Protect both image and manifest.
- **[Packaged Host](https://github.com/prism3d-app/prism3d/issues/544):**
  SQLite uses WAL, foreign keys and one owning process on a local filesystem,
  never a network share. New Unix files are private; protect the directory,
  existing database and sidecars as well. Validate external recovery in
  fresh disposable packages with the
  matching session and settings keys, origin and identity-provider configuration
  (or matching Supervisor integration), plus the other owners and their
  dependencies. Host and Machines check the settings key separately; matching
  one image does not validate the other.
- **Divergent recovery:** an older Host can name stale principals, grants or
  Home Assistant source revisions relative to surviving peers. A normal restart
  uses the same history, and stale IDs/revisions are not accepted as current.
  For a divergent restore, the recovery layer must establish lineage outside
  the restored stores, fence affected reads/writes, rotate the history and
  reconcile authority and source bindings before reopening them. Do not adopt
  newer references, clear holds from missing evidence, restore process-local
  proofs, or replay equipment commands. The coordinator does not implement
  deployment restore detection, a recovery command or a dispatch path.
