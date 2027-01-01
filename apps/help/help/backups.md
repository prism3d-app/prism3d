---
id: help.backups
title: Back up and restore your installation
---

Plan downtime. Prism3D doesn't take a coordinated online snapshot. Use your own backup tools and keep the databases, files and configuration from **one stopped installation** together. Save these instructions somewhere you can read them while Prism3D is down.

## Make a checklist before you stop

Record the product, release, image digests, HTTPS address and installed apps. Keep the Compose project name and ordered files, or the Helm release, namespace, values and storage claims. For each database, record the engine and where it lives. The paths below are for packaged SQLite deployments. If an installed owner uses PostgreSQL, back up its separate database instead of looking for its SQLite file.

| Installation | What to include |
| --- | --- |
| Prism3D workshop | Host (profiles and settings), Machines (printers) and Filament (stock), where installed. Include the Print queue database (`production.sqlite3`) if the workflow is enabled. SQLite files are in `/var/lib/prism3d/database` (`prism3d_database` in Compose). |
| With Projects | Projects (`projects.sqlite3`), Storage (`catalog.sqlite3`) and Slicer (`slicer.sqlite3`), even when server slicing is off. Keep `/var/lib/project-storage` (`projects_storage` in Compose), including the local Library, even if you use PostgreSQL. Exclude only its temporary `slices/` directory. |
| Standalone Filament | Its own Host and Filament databases. SQLite files are in `/var/lib/filament/database` (`filament_database` in Compose). |
| Storage without Projects | If configured, keep the directory named by `PRISM3D_STORAGE_DIR`, including `catalog.sqlite3` and `local/`. The usual directory is `prism3d-storage` beside the local owner database. |
| Managed timelapses without Projects | Keep the Machines database and the entire managed Storage volume (`clip_storage` in Compose or the Helm `-clips` claim). The default mount, `/var/lib/prism3d/storage`, contains `catalog.sqlite3` and `clips/`. This is the Storage registry for this configuration, not a second catalog. |

The Projects database alone contains neither the Storage catalog nor the files. Include every additional filesystem location and bucket, with its working directories, hidden markers, object versions and matching configuration. Include any separately stored media. Temporary slice results aren't backed up: slice those plates again if needed. Results saved to Library are part of its backup.

Server backups don't include drafts stored only in a browser. To include that work, save the [CAD design](help:cad.start-design#save-a-new-design), [CAD revision](help:cad.start-design#save-changes-as-a-revision), or [edited Slicer model](help:slicer.open-model#save-edits-to-library) to Library before taking the backup.

## Protect the keys

Keep secrets in protected storage separate from the data. Treat backups like credentials.

- Preserve the session key (`PRISM3D_SESSION_KEY`, or `FILAMENT_STANDALONE_SESSION_KEY` in standalone Compose). Don't rely on a temporary key generated at startup.
- Keep the workshop settings encryption key from the `prism3d_settings` volume or Helm `settingsKeySecret`, and the standalone settings key if used. Record `PRISM3D_HOST_GRANT_HISTORY` if the workflow is enabled.
- With Projects, protect `discover.key` and, if present, `community.key` in `/var/lib/project-storage`. Save the original mounted secrets for upgraded installations. Keep a secure copy of these keys separate from database backups. Restore each key with its original permissions.
- Save provider files and secrets, database connection details, and storage and connector keys. For managed S3 locations, keep both `slots.json` and its matching key. Protect any `tailscale_state` volume as a machine identity.

## Take one backup

1. Wait for equipment to be idle and transfers and migrations to finish. Block incoming traffic and external writers. Prevent automatic restarts during the backup.
2. In Compose, stop the application services in your existing project. In Kubernetes, stop the application workload and confirm its pod has terminated. Check that all app processes and background workers are stopped and nothing can write to the databases or file destinations. Leave PostgreSQL running for exports.
3. For SQLite, back up the **whole stopped database directory** on each volume or claim, including journals and WAL files. Preserve ownership and permissions. Never copy a live SQLite database or its individual files.
4. For PostgreSQL, use a consistent export such as `pg_dump` in custom format for each installed database. Don't copy a server's live data directory. Separately timed dumps while apps are writing don't form a recovery point.
5. Save the matching files and private configuration before allowing any writers back. Encrypt the set, keep a copy away from the deployment and verify checksums and completeness. Mark a failed or interrupted set unusable.

## Restore with the same release

> [!WARNING]
> A restored workshop can reconnect to equipment on startup. Keep the original stopped. Isolate the destination from printers, integrations, the live tailnet and live storage before starting anything. Never let two installations reach the same machines.

1. Use empty, private destinations. Verify the backup against your checklist. Restore the same product, versions, app selection, origin and keys. Don't use key replacement to silence a mismatch: it can discard saved credentials.
2. Restore whole SQLite directories on persistent local disk, not a network share. Start only the destination database servers for PostgreSQL. Restore each export to its matching empty database with the right owner, for example with `pg_restore` and `--exit-on-error` for a custom dump.
3. If Storage is installed, restore its catalog and matching destinations, including Library files or managed clips if installed. Check mounts, permissions and every database selection before starting the apps. For Helm, check the claims and the connection details in `existingSecret`. For Compose, check the project and all overrides.
4. If the Host was restored to a different point from its peers, keep access blocked. Old permissions and device bindings may no longer be valid. If the workflow is enabled, use a new `PRISM3D_HOST_GRANT_HISTORY` UUID before startup. Reconcile access, bindings and file references before reopening. If you can't reconcile them, restore a complete matching set.
5. Before starting an installation that sends Storage alerts, [check whether to suspend delivery](help:help.backups#suspend-storage-warnings-during-recovery).

## Suspend Storage warnings during recovery

Standalone Filament (including the Home Assistant App) and a workshop with Printers but without Projects can send Storage warnings at startup, before you open Settings. If Host or Storage was rolled back, or you can't verify that their histories are consistent with the installation before the restore, suspend delivery **before the first startup**, even for a rehearsal.

1. With the app stopped, create an empty `warnings.suspended` file **beside** the restored `catalog.sqlite3`, not inside `local/`, `clips/` or another managed destination. Use the mounted `PRISM3D_CLIP_STORAGE_DIR` for managed clips, or the configured `PRISM3D_STORAGE_DIR` or its default for other installs.
2. Leave the file in place through restarts. It stops Storage warning delivery only; it doesn't stop other workers or prevent you from opening Storage Settings.
3. Resume only after the operator verifies both restored histories against trusted pre-restore records, including the Host's notification receipts, and reviews active warnings and recipients. Don't assume a missing receipt means nothing was sent. If continuity can't be verified, leave warnings suspended. To resume, stop the app, remove the marker and restart.

## Check before reopening

Start only the restored installation, still isolated. Check `/health` for the workshop and `/api/filament/health` for Filament. Health alone doesn't prove the right data came back.

- Sign in at the original name. Verify the Admin roster and User restrictions. In a signed-out window, check that a workshop bookmark leads to sign-in, not workshop data. If asked to set up again, stop and check the Host database.
- If Filament is installed, open a known spool and check its weight, location and label. With Projects, open a known saved file and check its contents, not just the listing. If you use managed timelapses, open a known recording and check that it plays.
- Check private logs for key or migration errors. Review restored network access and credentials for changes made since the backup. Don't send or replay equipment commands as a test.

If any check fails, keep traffic blocked and preserve the original data. Correct the mapping or retry with a verified backup. For a rehearsal, shut down the isolated copy before returning to the original. For a real recovery, confirm the old installation can't restart before reconnecting the replacement.
