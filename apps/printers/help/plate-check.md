---
id: printers.plate-check
title: Check a build plate
---

As an Admin, open **Printers → … → Plate check** on a shared printer. Use a fixed [shared camera](help:printers.cameras): a manual camera URL, host USB camera, built-in Bambu camera or separate **Snapshot URL**. A separate snapshot URL takes priority. A discovered Moonraker stream alone or a private Prusa Connect or Buddy3D camera cannot supply the comparison photos.

## Calibrate with an empty plate

1. With the printer stopped, remove prints and debris, seat the plate and put the toolhead out of the way. Open **Calibration → Take new photo**.
2. Drag the numbered corners just inside the plate, or focus a corner and use the arrow keys. Avoid clips and moving parts. **Save area** changes the outline without adding a photo.
3. Inspect the whole plate in person and make sure the photo shows it empty. Name the lighting condition, confirm the checkbox and choose **Add empty reference**. This saves the photo and its outline. If the photo is too dark, washed out or featureless, adjust the light and retake it.
4. Keep up to five references for different lighting conditions. Use **View** to inspect a reference or **Remove** to delete it.

Recalibrate after moving the camera or changing the plate. Changing the saved printer connection, camera, snapshot source or rotation can remove the calibration and its reference photos.

## Compare a new photo

Before printing, choose **Check plate → Check now**. Compare **Current**, **Reference** and **Changes**. Orange highlights show differences inside the outline, not identified objects. Investigate a warning in person. If the image is dark, shifted or unavailable, restore the lighting and camera position before choosing **Check again**.

> [!WARNING]
> Always inspect the bed in person. A check can miss small, transparent or low-contrast objects, and a frozen camera can repeat an old picture. A match or no warning is not proof of an empty plate or permission to start. Stay clear of moving parts.

## Enable Bambu preparation checks

Automatic checks are off by default. On a supported Bambu printer, save an outline and an empty reference, then turn on **Check plate automatically before printing** in **Calibration**. Save or discard pending edits first. Enable it before the next job opens. This setting applies to the shared printer, not just your profile. Removing the last reference or resetting the calibration turns it off again.

Prism3D checks once at the first eligible preparation step at layer zero, **after the printer has accepted the job**. Look for the advisory on the printer card during preparation. If Prism3D misses preparation, sees the print too late or restarts, it does not run a catch-up check.

The Snapmaker U1 check belongs to an internal review after a verified transfer. It does not intercept jobs sent from a desktop slicer. Print queue cannot start prints in this alpha.

## Opt in to obstruction alerts separately

An eligible manual check or opted-in Bambu preparation check can send a **Possible plate obstruction** alert only when an Admin has separately saved that event and destinations in [Printer alerts](help:printers.printer-alerts#possible-plate-obstruction). Only a possible obstruction qualifies. Previewing calibration, a match, an unreliable or missing image and the internal U1 review send nothing.

The on-screen advisory does not depend on alerts. Neither a check nor an alert marks the bed clear, authorizes or starts a print, pauses a job, or releases work from the queue.
