---
id: printers.power-alerts
title: Send printer power alerts
---

In **Settings → Printers → Printer power alerts**, an Admin can set a watts threshold for a printer's assigned power meter. You do not need a switch, camera or power graph. The alert sends text and cannot operate the printer or an outlet.

1. Edit the printer's power alert. Turn on **Power alerts** and select the exact assigned meter. If no meter is assigned, set up its power role in **Settings → Devices** first.
2. Enter **Above (W)**. There is no default threshold. In **Delivery**, select the enabled destinations that should receive this alert. These choices are separate from print job alerts.
3. To change the text, choose **Edit message**. Use one line of plain text, up to 512 UTF-8 bytes. You may include `{printer}` and `{watts}` once each. `{watts}` uses the measured sample that triggered the alert, not the threshold or a later reading. Don't include credentials or private paths. Preview uses example watts and sends nothing.
4. Choose **Review**. Check the printer, meter, threshold and recipients before choosing **Save alert**. Saving never sends a test message.

## When an alert is sent

The first fresh measured reading **above** the saved threshold sends one alert to each selected, enabled destination. Remaining above the threshold does not repeat it, even after a restart. A fresh measured reading **at or below** the threshold re-arms the alert. An estimated, stale, missing or unavailable reading does not count as zero or re-arm it.

Turning alerts off stops new sends but cannot recall a message that is already being sent. Editing or re-enabling an alert does not repeat an ongoing alert. Only fresh measured watts from the currently reviewed meter can end it.

If a meter is replaced or its connection changes, explicitly review the current meter again. Changed, disabled and removed destinations do not silently become new recipients. Deselect unavailable choices and review any replacements before saving. If a save cannot be confirmed, reload to check what was saved.
