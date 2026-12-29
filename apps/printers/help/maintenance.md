---
id: printers.maintenance
title: Schedule and log printer maintenance
---

Open **Printers → Maintenance** to see what is **Due**, what is **Coming up**, and what was **Recently done** across the workshop printers you can use. **Coming up** lists future reminders in date order. Choose **Group by → Printer** for this visit, or save your personal starting view in **Settings → Printers → Default maintenance view**. Open a printer to see all its tasks and its **History**. A due reminder also links there from that printer’s Cards or Compact view.

Reminders and the log work while the printer is offline. They don’t send notifications, change printer status, or block, pause or delay a print. Personal Prusa Connect printers without a workshop connection do not have shared tasks or history.

## Schedule a task

1. Open the printer’s Maintenance page and choose **Add task**. Only an Admin can manage tasks. Tasks are optional.
2. Name the task and, if useful, name the part it applies to, such as *AMS 2*. Set how often it repeats in calendar days, weeks, months or years.
3. If the work was already done, enter **Last done** to record it in History. Otherwise, the first countdown starts on the date you add the task, shown under the task.
4. To change a task, choose **Edit** on the printer’s Tasks list. Turning a reminder off keeps its task and history; turning it back on uses the same baseline. **Remove task** removes the reminder but keeps completed work in History.

Calendar reminders use UTC: **Mark done** uses today’s date in UTC, and reminders become due at midnight UTC on the due date. Month and year intervals use the same day of the month when it exists, or the last day of the target month otherwise. For example, one month from 31 January 2024 is 29 February 2024.

## Complete a task

Anyone who can use the printer can choose **Mark done**. It saves a History entry under your signed-in profile and starts the next countdown from the date the work was performed, not when you entered it. Choose **Add details** to enter an earlier date or a note, or **Undo** to remove the entry you just made. If you correct or remove an entry, the task uses the latest remaining date performed, or the date the task was added if there are no completions left.

## Add an entry

1. Choose **Add entry** and select a printer. When you start from one printer’s history, that printer is selected for you.
2. Enter **What was done** and the **Date** you did the work. You can record work from an earlier date.
3. If useful, name the **Part of the printer**, such as *AMS 2*, and add a **Note**. The part is free text, not an inventory item.
4. Choose **Add entry**. Prism3D uses your signed-in profile to record who logged the work.

A standalone **Add entry** records work without changing a task’s countdown. To complete a task, use its **Mark done** action instead.

## Correct or remove an entry

Choose **Correct** on an entry you logged. Change the work, date, part or note, then choose **Save changes**. To delete the entry instead, choose **Remove entry** and confirm.

Admins can also correct or remove entries logged by other people. A correction keeps the original attribution. Removing a workshop printer permanently deletes its maintenance tasks and history, but does not delete its recorded print jobs.
