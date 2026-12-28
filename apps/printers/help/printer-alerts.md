---
id: printers.printer-alerts
title: Send printer job alerts
---

In **Settings → Printers → Printer alerts**, an Admin chooses which print events the workshop reports. Alerts start off. Opening the settings or previewing a message never sends one.

1. Under **Destinations**, select up to 16 enabled destinations. Adding a destination to the workshop does not automatically select it for printers.
2. Open **Print events** and choose the events to send, then choose **Back**. Each event is independent, including **Possible plate obstruction**. Finished means successful completion. Pauses and cancellations do not count as finishes or failures.
3. To change the wording of start, failure or finish, open **Message templates** and choose an enabled event. Edit **Message** and choose **Preview**. The sample uses Atlas as the printer name. Choose **Edit** to revise it or **Apply to draft** to keep it. **Cancel** leaves the draft unchanged.
4. Review any changes to **Progress and photos**, then choose **Save alerts** to apply events, messages and recipients together. **Discard and reload** restores saved choices. To stop all job alerts, clear the recipients and save.

## Progress and photos

The default progress milestones are 25%, 50% and 75%. The separate approaching-completion threshold starts at 95%; it does not signal a successful finish. In **Progress and photos**, enter distinct, increasing whole percentages from 1 to 99, with milestones below **Near the end**. Choose **Review changes**, then **Apply to draft** and **Save alerts**. Setting a threshold does not turn its event on.

Only verified printing progress counts, not warm-up, calibration or time remaining. If one reading crosses several thresholds, only the highest crossed threshold sends an alert. Skipped thresholds are not sent later, and neither a lower reading nor turning alerts on midway sends old milestones. **Bambu error** reports a recognized printer fault in Prism3D's words. It is separate from **Print failed**, which reports the print's outcome.

Photos are off for every recipient until an Admin selects **Include photos** for that exact recipient and saves. Only hosted `https://ntfy.sh` supports photos. Custom or self-hosted ntfy and Home Assistant keep receiving text on their configured targets. Anyone with the attachment link can see the photo while ntfy retains it, even without access to the topic. Prism3D cannot revoke a forwarded link.

An authorized print photo must belong to the current print. A successful finish uses the existing finish photo when there is exact job and camera evidence; Prism3D does not take another photo after completion. If the print photo is missing, late or over 2 MiB, the enabled alert stays text-only. Reviewing settings does not capture a photo, and a send with an uncertain result is never attempted a second time.

## Possible plate obstruction

Turn on **Possible plate obstruction** in **Print events** and save to notify the selected destinations when an eligible plate check finds a possible obstruction. Permission to run a check does not turn on alerts.

- **Manual:** An Admin chooses **Check** on a calibrated shared printer with a supported shared still camera. Opening Plate check or previewing a calibration photo does not send an alert.
- **Bambu:** An Admin must also turn on automatic checks for the calibrated printer before the job opens. The check runs at the first eligible preparation step at layer zero, after the printer accepts the job. It does not catch up after preparation or a restart.

A match, unreliable view or missing frame sends nothing. A recipient with photos enabled on hosted `https://ntfy.sh` may get the exact frame compared, never a reference photo or a later capture. The attachment-link disclosure above applies here too. Other eligible destinations receive text. If the check becomes stale or loses authorization before dispatch, no alert is sent.

This is an advisory, not a printer fault or clearance to act. It does not pause or start a printer, mark the plate clear, or release work. Follow the existing human review path.

## Write a message

Use one nonblank line of plain text, up to 512 UTF-8 bytes. Some characters use more than one byte. Control characters are not allowed. Include `{printer}` at most once for the printer name recorded at the start of the job. No other braces are supported. For example, `Print failed on {printer}` becomes `Print failed on Atlas`.

Do not include credentials, private file names or paths. Everyone at the selected destinations may see the text. Turning an event off removes its saved message.

## If an alert is missing

Alerts apply to newly observed events, regardless of [when a print counts in history](help:printers.print-history). Saving replaces the previous choices and withdraws alerts that have not been claimed for delivery. It cannot recall messages already being sent. Past events are not sent again.

Disabled, removed or changed destinations do not transfer your selection to a new connection. Deselect unavailable entries, review the current destinations and choose any replacements yourself. If a connection needs relinking, an Admin must set it up again first.

If the list is unavailable, a save cannot be confirmed or another Admin changes the settings, reload the alerts and check the saved choices before making changes again.
