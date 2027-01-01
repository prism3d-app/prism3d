---
id: printers.cameras
title: Set up a printer camera
---

A shared camera is visible to anyone in the workshop who can see the printer, even if they cannot operate it. Its address is not shown to viewers. Stills from shared cameras can also appear as finish photos. Prusa Connect snapshots and a Buddy3D feed set up on your Prusa Connect connection are private to your profile.

## Choose a shared camera

As an Admin, open **Printers → Add printer** or the printer's **… → Edit printer** (**Edit PrusaLink** on a linked printer). In **Camera**, choose a source:

| Source | How to set it up |
| --- | --- |
| Moonraker camera | Choose **Automatic** to use the camera Prism3D finds, or **A specific camera** to pick one listed by a saved printer. Choose **Disabled** to turn off both video and stills. |
| Built-in Bambu camera | Choose **Built-in camera or URL** and leave the camera address empty on a new printer. To return from a saved custom URL to the built-in camera, choose **Forget the saved camera** and save. |
| Network camera | Enter an RTSP, HTTP(S) MJPEG or HTTP(S) JPEG address in **Camera URL**. On Moonraker, choose **Custom URL** first. |
| USB camera | Choose **USB camera**, then a **USB device**, on a shared Moonraker, PrusaLink or Bambu printer. Plug it into the Prism3D server, not the device running your browser. It replaces the printer's own camera. For alpha packages, ask your operator to follow **USB cameras on the Prism3D host** in the alpha guide; the default Compose stack has no camera devices. |

Use the final network address reachable from the Prism3D server. Manual addresses cannot use loopback (including `localhost`), link-local, multicast or cloud metadata destinations. Redirects are not followed.

## Use JPEG snapshots

- **Only a still-image camera:** Enter its address in **Camera URL**. **Auto (from URL)** recognizes `.jpg`, `.jpeg`, `/snapshot` and `?action=snapshot`. Otherwise choose **Camera format → JPEG snapshots**. The view refreshes about once a second while watched; this is not live video.
- **A separate still image:** Keep the live source and enter an HTTP(S) JPEG address in **Snapshot URL**. Prism3D uses it for stills and finish photos without opening the live stream. If there is no stream, it becomes the camera view. If the separate still fails, Prism3D does not take the photo from a different source instead.

For a password-protected JPEG, use HTTPS and include the camera's own credentials in that URL. Prism3D does not copy the printer key or the live camera's password to a separate snapshot URL.

Leave a saved address blank to keep it when editing the same source. Replacing the camera clears its saved snapshot URL unless you enter a new one. Use **Forget the saved snapshot URL** to remove just the separate address.

## Test and rotate a shared camera

Use **Test camera** to check a URL or USB device before saving. In **Edit printer**, you can also test a listed Moonraker camera or the built-in camera on a saved Bambu connection. Use **Test snapshot** to check a separate still address independently. The result shows the original dimensions, JPEG size and time for one frame, not the frame rate. After saving, open the camera on the printer card and check that it shows the intended view.

If the built-in Bambu test cannot connect, check the printer's power and network. If the camera port refuses the connection, check **LAN Mode Liveview** on the printer and whether the network allows the displayed port. A refusal alone doesn't mean Liveview is off. If the port opens but there's no picture, check the LAN access code. For a certificate error, verify the printer address and serial number.

In **Camera rotation**, choose **0°**, **90°**, **180°** or **270°** clockwise, then save. **Camera default** follows Moonraker's rotation or uses 0° if none is reported. An explicit **0°** overrides Moonraker rotation but keeps its horizontal and vertical flips. Rotation changes the workshop view, not the camera, downloaded JPEGs or stored finish photos.

If a USB camera disappears, Prism3D keeps your choice rather than showing another feed. Reconnect it to the same port, then choose **Refresh** in the editor or **Try again** in the viewer. If the device still isn't listed, ask your operator to check the device mapping. After moving or swapping cameras, check the picture before using it again.

## View a private Prusa Connect snapshot

On a printer connected to your Prusa account, choose **View snapshot** to request the last picture uploaded to Prusa Connect. **Stale** means it is at least five minutes old. **Refresh snapshot** asks for the latest upload, not a new capture. Choose **Close** to discard the picture from the view.

On a linked printer, a configured shared PrusaLink camera hides the Connect snapshot and its controls, even while PrusaLink is offline. To turn off the private snapshot option, open **… → Edit printer** (**Manage Prusa Connect** on a linked printer), clear **Prusa Connect snapshots** and save. This does not change your local feed or the camera's uploads to Prusa.

## Connect a Buddy3D camera

[Pair the camera with Wi-Fi](https://help.prusa3d.com/article/buddy3d-camera_821264), then find the camera's own IP address, not the printer's. Prism3D reads the camera directly over unencrypted local RTSP, not through Prusa Connect. The server must be able to reach it on a trusted network. Do not forward its port to the Internet.

- **Shared on PrusaLink:** As an Admin, choose **Buddy3D camera** and enter its private IP where that option is offered, or enter `rtsp://192.168.1.72/live` in **Camera URL**, using your camera's address.
- **Private on Prusa Connect:** As the Admin who owns the connection, use **… → Edit printer** or **Manage Prusa Connect** if linked. Enter the camera's private IPv4 address in **Buddy3D camera IP** and save. Leave the field blank to keep it, or choose **Forget camera** and save to disconnect it.

Use the camera button on the card or switch to **Cameras**. Live video does not refresh cloud printer status. If video doesn't open, check that local RTSP is enabled, the camera sends H.264 and its address hasn't changed.

To control playback for your profile without changing the camera, see [Cameras view settings](help:printers.cameras-view).
