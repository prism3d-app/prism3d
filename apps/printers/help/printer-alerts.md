---
id: printers.printer-alerts
title: Send printer job alerts
---

In **Settings → Printers → Printer alerts**, an Admin chooses which print events the workshop reports. Alerts start off. Opening the settings or previewing a message never sends one.

1. Under **Destinations**, select up to 16 enabled destinations. Adding a destination to the workshop does not automatically select it for printers.
2. Open **Print events**. Choose **Print started**, **Print failed** and **Print finished** independently, then choose **Back**. Finished means successful completion. Pauses and cancellations do not count.
3. Open **Message templates** and choose an event you turned on. Edit **Message** and choose **Preview**. The sample uses Atlas as the printer name. Choose **Edit** to revise it or **Apply to draft** to keep it. **Cancel** in the editor leaves your draft unchanged.
4. Choose **Save alerts** to apply the events, messages and recipients together. **Discard and reload** restores the last saved choices. To stop all job alerts, clear all recipients and save.

## Write a message

Use one nonblank line of plain text, up to 512 UTF-8 bytes. Some characters use more than one byte. Control characters are not allowed. Include `{printer}` at most once for the printer name recorded at the start of the job. No other braces are supported. For example, `Print failed on {printer}` becomes `Print failed on Atlas`.

Do not include credentials, private file names or paths. Everyone at the selected destinations may see the text. Turning an event off removes its saved message.

## If an alert is missing

Alerts apply to newly observed events, regardless of [when a print counts in history](help:printers.print-history). Saving replaces the previous choices and withdraws alerts that have not been claimed for delivery. It cannot recall messages already being sent. Past events are not sent again.

Disabled, removed or changed destinations do not transfer your selection to a new connection. Deselect unavailable entries, review the current destinations and choose any replacements yourself. If a connection needs relinking, an Admin must set it up again first.

If the list is unavailable, a save cannot be confirmed or another Admin changes the settings, reload the alerts and check the saved choices before making changes again.
