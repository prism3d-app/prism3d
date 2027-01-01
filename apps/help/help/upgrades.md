---
id: help.upgrades
title: Restart safely and check before upgrading
---

Restarting the same release is not an upgrade. Only move your existing installation to a different release if the target explicitly supports your installed version. Otherwise, evaluate it in a fresh installation without attaching your existing data.

## Keep the same release

Before changing configuration, [back up the installation](help:help.backups). Wait until equipment is idle. Keep the same images, keys, database engines, volumes, file destinations and app selection. Stop the old application processes before starting replacements.

### Docker Compose

Use your original project name and the same ordered list of `-f` files, with the product file first. Include any new configuration override last. A plain restart doesn't apply changed environment variables or mounts.

For example, for a workshop named `workshop` using only the packaged `compose.yaml`, check the services, then recreate the stopped installation:

```sh
docker compose -p workshop -f compose.yaml config --services
docker compose -p workshop -f compose.yaml up -d --wait --no-build
```

For standalone Filament use your inventory project and `compose.filament.yaml` instead. Don't use `down -v`: it removes persistent volumes. Keep full configuration output private because it can include secrets.

### Kubernetes with Helm

Keep the same namespace, release, chart version, image versions, Secrets and claims. Apply the reviewed configuration to that release. Check that the replacement uses the original storage. Don't uninstall to restart. Keep a single workshop pod; never force-delete one on an unreachable node when it might still be running.

### Verify the restart

In the workshop, `workshop-schema` must finish successfully before `prism3d` starts. Projects prepares its own databases, and standalone Filament prepares its own at startup. Check private logs for startup errors and [verify your data and access](help:help.backups#check-before-reopening). If anything is missing, stop rather than setting up again.

## Check for a supported upgrade

Read the notes for your product and the target version on [GitHub Releases](https://github.com/prism3d-app/prism3d/releases). If your exact installed version isn't listed as a supported starting version, or compatibility is unknown, don't upgrade in place. A newer image name or a successful update check is not evidence of compatibility.

If there is a supported path, [back up the stopped installation](help:help.backups) before following the target release's instructions. Use its matching package, not a mix of app images from different releases. Startup can change the databases even if the app doesn't become ready. To return to the earlier release after a migration, restore its matching pre-upgrade backup; switching images alone is not a rollback. Restoring discards later writes.

## Evaluate a different release

1. Keep the original package and a verified backup of its data, configuration and keys. If there's no supported upgrade and you need to keep using the existing data, stay on the working release.
2. Use a different Compose project or Helm release with separate ports, address, keys, empty databases and empty file destinations. Keep it isolated from real machines and services. Don't attach an old Library or share an installation's volumes.
3. Check [first sign-in](help:help.first-sign-in) and permissions with test profiles. Stop the evaluation before returning to the original installation.

Changing a database URL doesn't convert SQLite to PostgreSQL. Switching products doesn't move an inventory. Never edit migration history, import an older shared dump into a single database or point older images at data changed by a newer release.
