---
id: settings.notifications
title: Set up notification destinations
---

In **Settings → Notifications**, a workshop Admin can add a destination once for the whole workshop. You don’t need Printers or an open browser for notifications. If Notifications is missing, check your Admin access and whether your installation provides it.

## Add a destination

Choose **Add destination** and give each destination a distinct display name. Use a name other Admins can recognize without putting private details in it. Check who can see messages before enabling delivery.

- **ntfy** works without Home Assistant. Use `https://ntfy.sh` or enter a trusted HTTPS server without a path, query, fragment or credentials. Enter a single private topic. Use up to 64 letters, digits, underscores or hyphens. If the server requires a token, enter it separately. Protect subscriptions too: knowing the topic may be enough to read messages.
- **Home Assistant** uses the [shared workshop connection](help:settings.home-assistant). Leave the service blank for `persistent_notification.create` or enter an allowed service such as `notify.mobile_app_myphone`. In the Home Assistant App, Supervisor manages the connection. Don’t enter a Core token. A Core outage can prevent delivery without ending your session or disabling ntfy.

Choose **Check and save**. This validates the settings, not whether a message can reach you. It sends no test message. The new destination starts **Disabled**. Open its name, turn on the switch and confirm **Enable destination**.

## Change where alerts go

Turning a destination off stops new deliveries for all apps. It can’t recall a message already sent. Turning it back on doesn’t replay old alerts. Each change creates a new revision: select it again in apps that choose recipients.

To replace a target, token or service, **add a new destination**. No saved token or selection transfers. Disable or remove the old destination separately, enable the new one and review the recipients in each app. Removing a Home Assistant destination doesn’t remove the shared connection.

[Storage warnings](help:settings.storage#which-warnings-are-sent) are text only. They never include file names, paths, photos or credentials. Where delivery is available, each enabled destination can receive low-space or unavailable-storage alerts. Check Storage directly if a message doesn’t arrive.

## Before opting in to printer photos

If your Printers app offers photos, opt in only for destinations where you are comfortable sharing the still. Only `https://ntfy.sh` supports printer photos through Prism3D. Self-hosted ntfy and all Home Assistant services stay text-only.

**Anyone with the ntfy file link can open the photo while ntfy keeps it.** A private topic does not protect that link. ntfy controls when the file expires, and Prism3D cannot revoke a forwarded link or remove a copy someone downloaded. If a photo is missing or too large, Prism3D can still send text. It does not send a second notification if an upload might already have gone through.

## If something changes

- **Relink required:** the Home Assistant connection changed or was removed. Check the shared connection and add a new destination for the current connection.
- **Unavailable:** check the connection or reload the list. An unavailable list doesn’t mean it’s empty. If a save couldn’t be confirmed, check what was saved before adding another destination.
- **Settings key unavailable:** ask the operator to restore the deployment settings key. Even ntfy destinations without a token need this key.
- **Settings or access changed:** review the current list with Admin access before trying again. Re-enter any required token. Saved credentials can’t be displayed.
