# Find models in Workspace → Discover

From a fresh checkout, `docker compose up --build -d` includes **SearXNG**. Open **Workspace → Discover** (`/workspace/discover`) and sign in with your [Prism3D profile](https://prism3d.app/docs/help/first-sign-in/). Built-in search needs neither a personal API key nor a community account.

1. For built-in search, first choose engines in **Settings → Library → Search providers → SearXNG**. The selection is private to your profile. Saving it does not restart anything, and testing the connection uses only those engines. If a deployment change removes a selected engine, update the selection before searching again.
2. Choose one search provider. **Search in** starts with MakerWorld, Printables, Thingiverse, MyMiniFactory and Snapmaker Space selected unless your operator has replaced the default list. Deselect sites to narrow the search. To include other public model sites, add their domains in **Settings → Library → Discover communities**. These additions are private to your profile.
3. Enter a query and press **Search**. Changing provider keeps your query and sites without sending anything. The results still identify the provider that returned them. There is no automatic fallback.
4. Results fill the shortest available column on wide screens and stack in search order on phones. **Load more** requests another page from the original provider where supported. If your saved engine selection changed, start a fresh search instead of mixing pages. The count is the number of distinct results loaded, not an estimate of all matching models. If a page fails, retry without losing earlier results. To avoid spending credits on repeated pages, Discover stops when every listing on a nonempty page is already displayed. If filtering removes the entire page and no engine failed, you can still continue when the provider offers another page.
5. Select a model to see the available pictures and longer excerpt. Opening the preview does not read the listing. **Open on site** opens it separately. **Save a link only** starts a shared Library project without fetching a file. [Import this model](projects-library.md#import-a-model) lets you review completed files or a ZIP after downloading them yourself. Transfer starts with **Save to Library**.

**Set a default provider:** Under **Settings → Library → Search providers → Default for Discover**, choose a configured provider for your profile. Every new Discover visit starts with that provider. **No default** starts with the first usable provider. Changing the picker on Discover lasts only for that visit. Neither changing the picker nor saving a preference submits a search.

If your saved default needs setup, Discover keeps the choice and gives you a link to Settings. It won’t send your query to another provider unless you select that provider and press **Search**. If your default is temporarily down or rate-limited, try again instead of changing the preference.

**Privacy:** SearXNG is private to the Compose stack, not offline. It sends submitted queries and site filters only to the engines in your saved selection. A hosted provider receives your query and site filters instead when selected. Your browser loads trusted previews from Brave's image proxy; results without a trusted picture still show the title and available text. Prism3D doesn't save search history or run a separate image search. A saved import can retain the selected title, short excerpt and preview URL as fallbacks for missing 3MF details, not the whole gallery.

**If built-in search isn’t responding:** A healthy SearXNG container can still have upstream engines refuse or rate-limit a request. Discover keeps usable partial results, but offers a retry or a provider switch if an engine failed and the page has no usable matches. Wait before retrying a throttled search, or explicitly select a configured hosted provider.

Operators can inspect SearXNG's in-memory engine errors on the private socket:

```sh
docker compose exec -T projects curl --unix-socket /run/project-search/searxng.sock \
  --fail --silent --show-error http://localhost/stats/errors
```

These statistics reset when SearXNG restarts. The endpoint is not exposed through Prism3D's web proxy, the OpenMetrics exporter is disabled, and Compose does not retain SearXNG logs. Error details can include upstream request information; review them before sharing.

## Make more SearXNG engines available

The bundled catalog makes DuckDuckGo and Mwmbl available for people to select; neither is queried by default. To offer a different catalog, copy the bundled `searxng.template.yml` to an operator-owned file and set its `use_default_settings.engines.keep_only` list and `engines` entries using [SearXNG's engine settings](https://docs.searxng.org/admin/settings/settings_engines.html). Every loaded engine must have `disabled: true`, not `inactive: true`: this lets Prism3D select it explicitly without enabling automatic category searches. Keep the `categories` preference unlocked and JSON responses enabled. Preserve the server settings in the template, including the placeholder secret that the image replaces on startup. Keep customized settings containing any upstream credentials out of version control.

Set `SEARXNG_SETTINGS_TEMPLATE` to the absolute path of the file in the deployment's Compose environment. Recreate only SearXNG to load it:

```sh
docker compose up -d --no-deps --force-recreate searxng
```

Unset `SEARXNG_SETTINGS_TEMPLATE` and recreate SearXNG again to restore the bundled configuration. This changes neither the socket-only connection to SearXNG nor any saved hosted search key.

## Run without SearXNG

To omit built-in search, use a current Docker Compose v2 with `!reset` support:

```sh
docker compose -f compose.yaml -f deploy/compose/no-searxng.yaml up --build -d
```

Keep both `-f` arguments on subsequent commands. Include any other override files explicitly. If retiring an existing instance, first stop and remove just that disposable service with `docker compose rm -sf searxng`. The override also tells Projects not to offer SearXNG. Simply stopping the container leaves it listed as installed but unavailable. Projects starts independently; if search fails, check `docker compose ps searxng`, retry or explicitly select a different configured provider.

Without SearXNG, each person needs **one** working hosted connection for Discover. Saved projects and manual imports remain available without search.

## Connect hosted search providers

On a fresh installation, Projects automatically creates `/var/lib/project-storage/discover.key` on its private volume. It encrypts personal API keys and is never sent to a provider. No operator setup is required. Preserve the file across restarts, including with PostgreSQL. Keep a protected copy separate from database backups. For an existing installation with saved connections, see [Upgrading](#upgrading).

If `/workspace/discover` returns **404**, check that the release includes Projects and that `docker compose ps projects` shows the service running.

In **Settings → Library → Search providers**, choose **Add** and enter your own [Brave Search](https://api-dashboard.search.brave.com/documentation/quickstart) or [Tavily](https://app.tavily.com/) API key. **Test and save** checks it before replacing anything. Each provider can be tested, changed and removed separately. Tests, searches and additional pages can consume credits. Check your provider's plan and terms.

**Manage** shows the saved connection without revealing its key. Tests and searches update that provider’s status. Hitting a request limit doesn’t mark the connection as broken. Use **Edit connection → Replace key** to enter a new key. A failed replacement leaves your previous connection in place. If another session changes the connection during a removal, review the new connection before confirming again.

Tavily Basic returns at most 20 candidates in one request. Brave supports up to ten pages of 20 candidates. Filtering and duplicate removal can reduce those numbers. [Serper](https://serper.dev/terms) is a business-to-business service, disabled by default. Only eligible deployments should set `PROJECT_SERPER_ENABLED=true` before bringing up Projects. Discover uses the first organic results page only for Serper; it does not assume additional pages or charges.

## Community accounts

Open **Settings → General → Connected accounts** or follow the shortcut from **Settings → Library**. Connections are optional and private to your Prism3D profile. They do not change public search, model previews, **Open on site** or the file handoff. A search key isn't a community login. Never enter a community password, verification code, cookie or access token in Prism3D.

**Prusa Connect (experimental).** Sign in to your Prism3D profile and choose **Connect** next to **Prusa Connect** in the **Connected accounts** card. No cloud API key or extra Compose configuration is needed.

Choose a connection name, then continue to Prusa to sign in. Return in the same browser and Prism3D profile within ten minutes. You can connect more than one account under different names.

After sign-in Prism3D looks for printers on that connection. Choose **Review printers** or **Not now**. You can also choose **Check for new printers** later, or start from **Add printer → Prusa Connect**. A failed lookup does not undo sign-in or affect Printables.

Select the printers you want and test them. Retry failures or continue with only the printers that passed. Check the names, locations and count before you confirm. Nothing is added automatically. Each printer is added for your profile, not everyone in the workshop.

On **Printers**, Prusa Connect printers appear alongside local printers in the same counts, filters, search and groups. Progress, time left and estimated finish are from the **Last checked** time, not a live feed. Choose **Refresh** to check again. While the fleet is visible, Prism3D also checks the cloud when needed: about every 30 seconds while printing, a minute when paused or needing attention, five minutes when idle and ten minutes when offline. Outages and rate limits can delay checks. Do not use these readings as a safety alarm.

In **Cards** or **Compact**, expand the details to see the connection and location, plus nozzle and bed temperatures, targets, nozzle diameter and firmware when Prusa reports them. These readings are for reference only. Cloud controls are not available.

Use the printer’s **…** menu to edit its name or location or remove it from your profile. These changes do not affect Prusa Connect, other profiles or shared PrusaLink printers. Removing a connected account removes its printers from your profile.

### Use PrusaLink and Prusa Connect together

For **Add local connection**, prefer an `https://` address with a trusted certificate. A bare address uses HTTP and requires PrusaLink Digest authentication. Digest keeps the raw key out of the request but does not encrypt traffic or verify the server. Use it only on a trusted network. If the printer only accepts an API key header, use HTTPS.

- **Already using Prusa Connect?** As the Admin who owns the connection, choose **… → Edit printer → Add local connection**. Enter the printer address and PrusaLink API key, choose a model and enter a workshop name. Review who can see the local printer, check **Share this printer with the workshop**, then choose **Connect and share**. Users and Admins see its shared details, address, status and jobs according to workshop permissions. Your Prusa account, private labels and private camera are not copied.
- **Already using PrusaLink?** Sign in to Prism3D, choose **… → Link Prusa Connect**, then test the printer on your account. Confirm **Link to** the matching workshop printer. You can also link a match during normal Prusa Connect enrollment.

Both connections must report the same verified hardware identity. Names, model and IP address are not proof. If identity cannot be verified, check the API key and firmware, refresh the cloud printer and retry. Do not create a second workshop printer.

The single card uses PrusaLink first. Prusa Connect can fill in missing temperatures and targets, print progress, time left, estimated finish, nozzle diameter and firmware. A local zero is a reading, not a gap. For example, a heater that PrusaLink reports as off stays off on the card.

Select **PrusaLink + Prusa Connect** under the printer name to see which readings come from each connection. The time is the last successful Connect sync on your local clock. **Last synced** means the card no longer uses that check for live readings. **Not synced yet** means there’s no successful check to show.

If PrusaLink stops answering, **Prusa Connect only** means monitoring is read-only. Your camera remains available. If neither connection has current readings, the card shows **Offline** and the most recent known sighting. Cloud monitoring does not send commands or create workshop job or filament records. When PrusaLink returns, local readings and controls return automatically. **Manage Prusa Connect → Unlink Prusa Connect** removes only your private binding and its camera. **Remove PrusaLink** removes the local connection for the workshop.

### Shared camera and snapshot URLs

See [Set up a printer camera](../../apps/printers/help/cameras.md) in Printers Help. For server-side USB setup, see [USB cameras on the Prism3D host](#usb-cameras-on-the-prism3d-host).

### Test and rotate a shared camera

See [Test and rotate a shared camera](../../apps/printers/help/cameras.md#test-and-rotate-a-shared-camera) in Printers Help.

### Limit the frame rate for your profile

See [Limit each feed](../../apps/printers/help/cameras-view.md#limit-each-feed) in Printers Help.

### Check a build plate

See [Check a build plate](../../apps/printers/help/plate-check.md) in Printers Help for calibration and manual comparisons.

#### Automatic checks

See [Bambu preparation checks](../../apps/printers/help/plate-check.md#enable-bambu-preparation-checks) and [the separate alert opt-in](../../apps/printers/help/plate-check.md#opt-in-to-obstruction-alerts-separately) in Printers Help.

### Record and edit timelapses

See [Record and edit timelapses](../../apps/printers/help/timelapses.md) in Printers Help. Non-Docker installations need `ffmpeg` (with `libx264` and AAC) and `ffprobe` on the printer service's `PATH`. Clips are stored in the workshop database by default; see [Managed timelapses](deployment.md#managed-timelapses) for the Workshop without Projects.

### Share a printer with OBS

As a workshop Admin, open **Settings → Printers → Streaming overlays**. Choose a shared printer, then select the details to show. **File name** is off by default. Enabling it shares the file name, not its folder. Personal Prusa Connect and Buddy3D cameras aren't available here.

1. Choose **Landscape** (1920 × 1080) or **Portrait** (1080 × 1920). Adjust the text size, artwork, gradient colors, backdrop opacity and Prism3D logo. **Show preview** starts the camera. To layer graphics over an existing video source instead, turn off **Include camera video**. The checkerboard represents transparency.
2. Choose **Create OBS link**, give it a recognizable label, select an expiry (1 hour, 24 hours, 30 days or 1 year), and check exactly what the link shares. Camera frame rate applies to this source, not to the printer or anyone else's view.
3. Select **Create link** and copy the URL before leaving the screen. In OBS, add a **Browser** source, paste the full URL including the part after `#`, and set its width and height to the chosen dimensions. OBS must be able to reach this Prism3D installation. Use HTTPS outside a trusted local network.

Treat the URL like a password. Anyone with it can see the selected information without signing in, including future jobs until it expires. Editing the builder doesn't change links already issued. To stop sharing or replace a lost link, open **Overlay tokens**, revoke the old link and create a new one. Revoking clears the output on the next check. Changing the saved printer connection or replacing the selected camera also invalidates affected links.

### USB cameras on the Prism3D host

Use a webcam connected to the **server**, not the phone or laptop displaying Prism3D. The default Compose stack has no camera devices. Choose one of the two optional setups below, not both. Keep any other Compose files your workshop normally uses in the command. Changing the printer service restarts monitoring, so do this between jobs.

**Try it without a webcam.** The [test-pattern overlay](../../e2e/camera-test.compose.yaml) supplies moving color bars from FFmpeg without opening a camera. This also works on a Mac running Linux containers:

```sh
docker compose -f compose.yaml -f e2e/camera-test.compose.yaml up -d --build prism3d
```

**Use a real USB webcam on Linux.** Connect a standard USB Video Class (UVC) camera to the Docker host. Find its primary capture device and substitute its actual name below. `stat -L` gets the device's group number, not the symlink owner's group.

```sh
ls -l /dev/v4l/by-id/*-video-index0
export USB_CAMERA_DEVICE=/dev/v4l/by-id/usb-EXAMPLE-video-index0
export USB_CAMERA_GID=$(stat -Lc '%g' "$USB_CAMERA_DEVICE")
docker compose -f compose.yaml -f deploy/compose/usb-camera.yaml up -d --build prism3d
```

The [USB overlay](../../deploy/compose/usb-camera.yaml) grants the non-root printer service access to that one device. For more cameras, map each additional capture device to a distinct `/dev/videoN` in the container and add its group if needed. Do not mount all of `/dev` or enable privileged mode. On macOS and Windows a webcam must first be available as a Linux video device in Docker's VM. Otherwise use a [network camera URL](../../apps/printers/help/cameras.md#choose-a-shared-camera).

After setup, follow [Choose a shared camera](../../apps/printers/help/cameras.md#choose-a-shared-camera) in Printers Help. The test-pattern device appears as **USB test pattern**.

If the host cannot open a camera, check permissions and close other camera apps. If Linux assigned a new video number, recreate the printer container with the same device mapping. Identical cameras without unique serial numbers are distinguished by port; moving one may require selecting it again.

To stop using USB or the test pattern, first choose another source and save. For Moonraker you can also choose **Disabled**. Recreate the service without the camera overlay to remove device access.

### Prusa Connect snapshots

See [View a private Prusa Connect snapshot](../../apps/printers/help/cameras.md#view-a-private-prusa-connect-snapshot) in Printers Help.

### Buddy3D camera

See [Connect a Buddy3D camera](../../apps/printers/help/cameras.md#connect-a-buddy3d-camera) in Printers Help.

**Snapmaker Space** is a built-in **Search in** filter for `space.snapmaker.com`. If your operator has replaced the default sites, you can add that domain under **Discover communities**. Use **Open on site** to sign in with your [existing Snapmaker account](https://wiki.snapmaker.com/en/snapmaker_space/FAQ_for_Snapmaker_Space), choose a print profile and download the 3MF. Return to Discover to import the file. Prism3D doesn't link the account or sync your saved models.

**MyMiniFactory** supports connecting and checking an account when the operator has registered the workshop. In **Connected accounts**, choose **Connect**, then sign in and review consent on MyMiniFactory. Return in the same browser, signed into the same Prism3D profile, within ten minutes. The provider handles any MFA. Only the latest attempt can finish. A failed replacement leaves the existing connection intact.

This first integration verifies the grant only. MyMiniFactory describes its `basic` permission broadly: it can include private data and acting on your behalf. Prism3D does not use it to read your library, change anything on the site, fetch pictures, or download files. Decline if you don't want to grant that permission. **Test connection** checks whether access is still active. A request limit or outage is not a revocation. When access expires, use **Reconnect**. Prism3D doesn't retain refresh tokens.

**Disconnect** removes local access and cancels any pending replacement. Imported models and other connections stay in place. MyMiniFactory's published web flow doesn't document a revocation endpoint. To withdraw the site's authorization as well, manage app access at MyMiniFactory or contact its support.

### Enable MyMiniFactory as an operator

1. [Register a web application](https://www.myminifactory.com/pages/for-developers) for your workshop. Set its exact callback to the workshop’s HTTPS origin followed by `/api/projects/community-accounts/myminifactory/callback`. Use this same origin to open Settings. The callback is a browser redirect, not a reason to expose Projects publicly.
2. Supply the issued ID and secret as `client-id` and `client-secret` in the [read-only connector mount](#connector-files). Projects generates a separate `/var/lib/project-storage/community.key` to protect grants. Back it up securely.
3. Recreate Projects with the mount and your existing deployment settings. Check that **Connect** is available in **Connected accounts**. Keep request bodies, authorization headers and OAuth callback query strings out of proxy logs.

An incomplete registration disables connection attempts without disabling search. If a workshop removes the integration, people can still disconnect stored grants. For the other communities, sign in on the original site. See the [permission decisions](../../docs/development/community-accounts.md).

### Connector files

Only MyMiniFactory registration and recovery of older keys need a secret mount. Use a private directory outside the checkout with a single value per file, readable by Projects (UID 10001). For Compose, add this to your deployment override, replacing the example host path:

```yaml
services:
  projects:
    volumes:
      - /etc/prism3d/project-connectors:/run/project-connectors:ro
```

For Helm, keep `projects.connectorsSecret` pointing to the existing Kubernetes Secret. The chart mounts its entries as files instead of environment variables:

| Secret entry | File in `/run/project-connectors` |
| --- | --- |
| `PROJECT_MYMINIFACTORY_CLIENT_ID` | `client-id` |
| `PROJECT_MYMINIFACTORY_CLIENT_SECRET` | `client-secret` |
| `PROJECT_DISCOVER_KEY` | `discover.key` |
| `PROJECT_COMMUNITY_KEY` | `community.key` |

## Upgrading

Stop older Projects instances and back up the database, private volume and original secrets before upgrading. If you used environment variables for credentials, move the original values to the [connector files](#connector-files) before restarting. Use the existing base64 values unchanged. Never share keys between search and community accounts. Upgrade Projects and Settings together.

Projects uses a mounted recovery key to unlock credentials only when saved credentials exist and the corresponding private key file is absent. Even a damaged private file takes precedence. With Projects stopped, restore the original private file or move the damaged entry aside before mounting the original secret. Keep the mount in place for subsequent starts.

If the workshop has saved connections, test a known working connection before allowing new saves. An enabled **Add** button does not prove the key matches. Do not create replacement keys to recover old connections. If no connections exist, choose **Add** to set up the first one.

For older installations applying migration 19, the migration keeps existing Brave credentials, connection health and custom communities and discards the retired Mojeek key. It does not revoke that key at its issuer. Do not downgrade against the upgraded database; restore the matching backup if you need to roll back.
