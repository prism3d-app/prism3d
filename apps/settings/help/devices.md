---
id: settings.devices
title: Choose and verify device readings
---

Only a workshop **Admin** can set up a source or change a link. **Settings → Devices** needs a registered device provider and binding support. Current packages don’t enable this screen. To link readings where the Home Assistant integration is available, use [Home Assistant in General](help:settings.home-assistant-devices) instead. If Home Assistant manages the connection, don't enter a Core address or token.

On an installation with Devices, choose **Try again** if connections couldn't load. That isn't the same as a loaded list with no connections. If you see **No binding destinations installed**, there is no installed app or capability to link a reading there. Adding a connection won't create one.

## Choose a source

1. Choose **Add connection** and select the provider. Verify the device independently. Use Tasmota on a trusted isolated network only: its web password travels unencrypted. ESPHome uses a node encryption key. Only MQTT needs an external broker, a read-only account and exact topics.
2. For HomeKit, use an unpaired IP sensor and its setup code. For Matter, use the workshop controller and a fresh commissioning window. Stop on a pairing conflict. If an answer is lost, check the controller and accessory before trying again. Do not reset a shared device.
3. Choose **Find devices**, the connection and a reading. Check the source as well as the name. Two integrations may report the same meter. Pick just one for each reading.
4. Choose the place or printer and review the link. For example, select **Humidity** from the shelf sensor for a dry storage shelf. A dryer can use power in watts and a cumulative energy counter. Filament determines drying sessions, not the meter.

> [!WARNING]
> A meter does not grant control. Confirm a switch only after checking that its outlet powers just that printer. A power cut can interrupt printing and cooling. Linking a reading never operates equipment.

## Check or change a link

Open a connection to check its health. A stale value is old, not a current measurement. A missing or unavailable source does not mean zero or off. Check connectivity and identity before choosing another source.

Under **Linked readings**, open the exact assignment. **Change source** starts a new interval after review. Unverified time is a gap. Review any automations that refer to the old link. **Remove link** lists the affected readings before confirmation. It keeps history and does not unpair a device. Cancel if the source, destination or readings don’t match.
