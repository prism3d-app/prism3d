---
id: printers.monitor
title: Check a running print
---

Open **Printers → All printers** and [find the printer](help:printers.fleet) by name. Use **Cards** to see the job and readings together. If the card is collapsed, use the arrow beside the printer name to show details.

## Read the job status

Check the file name so you know which job you are looking at. When the printer reports progress, the bar shows how much of the job is complete. The time left and finish time are estimates.

![Atlas printing bracket.gcode at 40%, with 15 minutes left and temperatures for four toolheads, the bed and the chamber.](detail-desk-light.png "On this Snapmaker U1, the dot and the word active identify T3 as the current toolhead.")

## Compare temperatures

The large number on each tile is the measured temperature. If the bed shows **54°** with **→ 60°** underneath, it is below its target. When the reading gets close to the target, the caption changes to **at 60°**. A heater marked **off** can still be hot.

On a local printer, select a temperature tile to see its **History**. On a phone the graph opens at the bottom of the screen. Not every printer reports every temperature or target.

## Read a print graph

Where **This print** is available with a reading selector, open a temperature or fan tile and select the reading you want. Check the printer, print name and run before comparing values. A job can show readings during warm-up before it [counts in history](help:printers.print-history).

The solid line shows readings. A dashed line shows a reported target. Choose **Table** for times, values and gaps in text. Min, max and average use measured values, not estimates or the number of points drawn. A summary covers several measurements.

A gap is not a zero. The channel may have been unavailable, capture may have been off, or older readings may no longer be kept. **Coverage unknown** means Prism3D cannot confirm what happened during that interval. Live readings do not fill gaps.

The hour and day ranges show device history for the tile you opened, including other prints. Choose **This print** to return. **Close** or Escape returns to the tile.

## Reopen a recorded print

Where available, choose **Print history** in **Printers** or the readings panel. Select the printer, run and start time, not just the file name. A print started outside Prism3D can appear here too. A failed or interrupted print can have a complete recording.

Choose a reading to see its **Retained graph**. After the print ends, **View archive** checks for a separate recording of that run and reading. It can still be available after the graph expires. **Table** shows the readings and gaps in text. **Back** returns to the graph for the same reading. **Print history** returns to the list.

- **Verified archive** means the recording was checked. It can still be incomplete. A capture limit does not tell you exactly when readings went missing. Do not use the last sample as a cutoff.
- **Recording pending** means the archive is not ready. **Try again** later. If the recording cannot be verified, Prism3D does not show unverified readings.
- **No recording** means there is no matching archive. **Recording expired** means one was kept but is no longer available.

## Why can I see progress but not pause?

- Users can follow a shared print even without permission to operate the printer. Only an Admin can pause, resume or stop it, and only if the connection supports the action.
- A Bambu Lab printer can report progress in **Monitoring only** mode. An Admin can open **Edit printer → Recheck controls** to [check Developer Mode](help:printers.connect#bambu-lab).
- A printer connected only through **Prusa Connect** shows a snapshot, not controls. Check **Last checked** and choose **Refresh** for a new reading.
- An [offline printer](help:printers.fleet#check-an-offline-printer) may still show its last readings. Check the printer itself before relying on them.
