---
id: printers.timelapses
title: Record and edit timelapses
---

Only workshop Admins can configure capture, link recordings, play or download clips, edit or delete them. The gallery is not an OBS source.

## Set capture for new prints

Open **Printers → Timelapses → Capture settings**, or **Settings → Printers → Print history → Timelapse capture settings**. Choose a mode for each printer, then **Apply to new prints**. This does not start a print or change one already in progress. Capture settings are independent of [when a print counts in history](help:printers.print-history).

| Mode | What it needs |
| --- | --- |
| **Off** (default) | No recording or import for new prints. |
| **Import Bambu video** | Enable recording in your slicer before sending the print. The Bambu printer needs working local storage and FTPS access with its LAN access code. Prism3D copies the recording after the job, without turning on recording itself or deleting the printer's original. |
| **Layer capture** | The printer must report layer numbers. Prism3D cannot infer them from elapsed time, height or percentage, and standard PrusaLink status does not provide them. Prism3D takes a fresh picture per new layer it observes, without moving the toolhead or bed. Fast layers or an unavailable camera can leave gaps. |

Layer capture uses a separate **Snapshot URL** first, otherwise a supported [shared camera](help:printers.cameras), including host USB or built-in Bambu. For a discovered Moonraker camera, set a manual camera URL or a separate snapshot URL. The private Prusa Connect and private Buddy3D feeds aren't used. Changing a camera during a print does not switch that recording to another camera.

## Match or retry a recording

If Prism3D can't confidently match a Bambu clip to a job, look for **Recording not linked** in **Timelapses**. Choose **Review files**, compare the printer, job and time with the listed files, and select **Attach to print** only if you know which file belongs to that job. Otherwise choose **Leave unlinked**.

For a failed recording, fix the printer, storage or camera issue first, then choose **Retry** if available. Layer capture can retry encoding saved frames, but cannot recreate missed pictures. If the gallery says **No frames recorded**, check layer reporting and the camera before the next print; there's nothing to retry for that job.

## Play, export or edit a clip

1. Filter **Timelapses** by printer and choose **View print**. Use **Download MP4** to save the stored clip. **Playback speed** changes only how you watch it, not the download or stored video.
2. Choose **Edit timelapse** (or **Edit** in the gallery) to set the start and end and **Video speed**. Optionally add an MP3 or WAV up to 16 MiB. The audio repeats to fit the video and has its own volume. Unmute the player to hear audio.
3. Under **Save as**, choose **New copy**, then **Render copy**, to keep both the original and an edited clip. **Replace original** asks for confirmation and overwrites the Prism3D clip only after a successful render; it does not change the file on the printer. You can leave while rendering or cancel a pending render from the gallery. Failed or canceled edits leave the original intact.

## Manage stored recordings

Each video is limited to 128 MiB. Layer capture can keep up to 10,000 pictures or 512 MiB per print. A capture that stops at the limit is marked incomplete. A failed encode may retain frames for retry.

Recordings take workshop storage, including in backups. Open a recording and choose **Delete timelapse** to remove it from Prism3D; this does not delete a Bambu source file. Ask the workshop operator about available space or alpha managed storage.
