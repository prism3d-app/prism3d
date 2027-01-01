---
id: printers.cameras-view
title: Manage live camera feeds
---

Open **Settings → Printers → Cameras view** to change playback for your own profile. The choices do not change a camera’s configuration or anyone else’s view.

## Choose how many feeds play

In **Live feeds**, choose how the **Cameras** layout uses your connection:

- **All open tiles** plays every open camera by default.
- **A set number** plays up to **Maximum live feeds** in display order. A floating feed counts toward the limit. Other tiles show snapshots. Start with two live feeds and snapshots every ten seconds, or change **Refresh other tiles every** to suit your connection.
- **Paused until played** waits until you choose **Play** or float a feed.

Collapse a tile to stop its feed. Turn off **Show printers without a camera** to hide those rows in Cameras, not to remove printers from [the fleet](help:printers.fleet).

## Limit each feed

**Maximum frame rate** applies to live video in Cards, Compact, Cameras and floating playback. It does not change snapshot refresh. With a limit, RTSP and WebRTC feeds show only key frames, so playback may be slower than the number you chose. Return to **Original** for the uncapped feed.

Choose **1, 2, 5, 10 or 15 fps**. Try **2 fps** when watching several feeds over a slow connection. MJPEG and USB show the latest available frame; a slow camera won't speed up. If a limited feed shows no new picture for 12 seconds, **Waiting for a new frame…** marks the last picture until the next one arrives.

If your camera settings don't load, you can still open a feed in Cards or Compact at the last known rate, or **Original** if none is known. Choose **Try again** to reload your settings.

To change the source or rotation for everyone, see [Set up a printer camera](help:printers.cameras).
To start each visit in Cameras, change [Fleet display](help:printers.fleet-display).
