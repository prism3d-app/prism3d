---
id: printers.maintenance
title: Schedule and log printer maintenance
---

Open **Printers → Maintenance** to see what is **Due**, what is **Coming up**, and what was **Recently done** across the workshop printers you can use. Choose **Group by → Printer** for this visit, or save your personal starting view in **Settings → Printers → Default maintenance view**. Open a printer to see its tasks, print hours and **History**. A due reminder also links there from that printer’s Cards or Compact view.

Reminders and the log work while the printer is offline. They don’t send notifications, change printer status, or block, pause or delay a print. Personal Prusa Connect printers without a workshop connection do not have shared tasks or history.

## Manufacturer recommendations

New and existing workshop printers start with the maintenance intervals the manufacturer publishes for that model, where Prism3D supports the interval. A model without verified guidance starts without recommended tasks. Open a task’s source link to see the manufacturer’s instructions before doing the work.

When the manufacturer gives a range, Prism3D uses its midpoint. For example, a published range of 3–6 months starts at 4½ months. The original range stays visible even if an Admin changes the interval. Half-month reminders fall on the first UTC date at or after the midpoint between the two calendar dates.

Admins can turn off individual reminders or pause the whole set in **Recommended tasks**. Pausing the set leaves custom reminders alone. Resuming it keeps individual choices, and updates don’t restore removed tasks or overwrite edits.

The initial calendar countdown starts when the task was added. A print-hour reminder waits for a usable reading or starting hours; you can enter those later without holding up setup or calendar reminders. Starting hours don’t make a printer without usable print-time reports count time automatically.

## Schedule a task

1. Open the printer’s Maintenance page and choose **Add task**. Only an Admin can manage tasks. Tasks are optional.
2. Name the task and, if useful, name the part it applies to, such as *AMS 2*. Choose **Calendar time**, **Print hours**, or **Whichever comes first**. An hour interval counts time printed by the whole printer, not just that part. A combined reminder becomes due when either interval is reached.
3. If the task form offers **Last done**, enter it to record earlier work in History. Otherwise, the first countdown starts when you add the task.
4. To change a task, choose **Edit** on the printer’s Tasks list. Turning a reminder off keeps its task and history; turning it back on uses the same baseline. **Remove task** removes the reminder but keeps completed work in History.

Calendar reminders use UTC: **Mark done** uses today’s date in UTC, and reminders become due at midnight UTC on the due date. Month and year intervals use the same day of the month when it exists, or the last day of the target month otherwise. For example, one month from 31 January 2024 is 29 February 2024.

## Enter or correct print hours

The **Print hours** card shows where the number came from. Prism3D reads the total when the printer reports one; that number can reset. If a printer doesn’t report a total, an Admin can enter its starting hours. Prism3D adds the print time it can verify, including failed and canceled prints when their print time is known.

Choose **Correct** to enter a different total. If the printer reports a number, you can also switch back to using it. Changing the displayed number does not count as printing or erase time already counted toward a task.

Hours may be missing for prints made before the printer was added, while Prism3D wasn’t watching, or when the printer doesn’t report a usable print time. A total from observed jobs is not a lifetime total. If print time isn’t available, you can still use a calendar reminder.

## Complete a task

Anyone who can use the printer can choose **Mark done**. It saves a History entry under your signed-in profile and restarts both intervals on a combined task. Choose **Add details** to enter an earlier date or a note, or **Undo** to remove the entry you just made. If you correct or remove an entry, the task uses the latest remaining completion, or its starting point if there are no completions left.

If you took a counted supply out of stock, choose it under **Part used (optional)** in **Add details**. Just marking the work done does not change stock. Saving a selection takes one unit from [Parts & supplies](help:printers.parts) if any are on hand. If none are left, History still records the supply, but the count stays at zero. History keeps the name and unit as you recorded them. Undoing or removing an entry returns only a unit that was actually deducted.

When you enter an earlier date, Prism3D uses the print-hour evidence for that date if it has it. If the hours at completion aren’t known, Maintenance says so instead of borrowing today’s hours. The calendar interval still works on a combined task, and the next completion with known hours restarts the hour interval.

## Add an entry

1. Choose **Add entry** and select a printer. When you start from one printer’s history, that printer is selected for you.
2. Enter **What was done** and the **Date** you did the work. You can record work from an earlier date.
3. If useful, name the **Part of the printer**, such as *AMS 2*, and add a **Note**. The part is free text, not an inventory item.
4. Choose **Add entry**. Prism3D uses your signed-in profile to record who logged the work.

A standalone **Add entry** records work without changing a task’s countdown. To complete a task, use its **Mark done** action instead.

## Correct or remove an entry

Choose **Correct** on an entry you logged. Change the work, date, part or note, then choose **Save changes**. To delete the entry instead, choose **Remove entry** and confirm.

Admins can also correct or remove entries logged by other people. A correction keeps the original attribution. Removing a workshop printer permanently deletes its maintenance tasks and history, but does not delete its recorded print jobs.
