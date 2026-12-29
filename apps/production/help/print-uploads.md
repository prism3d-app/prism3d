---
id: production.print-uploads
title: Keep or recover a print upload
---

In the full workshop with Print queue enabled, open **Printers → Print queue → Your print uploads** and choose **Open Print uploads**. Only the profile that uploaded a file can see it. Uploading doesn't add a job, start a print or add anything to Library.

1. Choose **Upload a file**. Selecting a `.gcode`, `.bgcode` or sliced `.3mf` starts the upload to the default storage location.
2. Look for the filename in **Uploads**. Open it to check the removal date or see why the file is being kept.

If the connection drops, use **Upload again** when offered to retry the same file. If a 3MF contains a model but no print instructions, [add it to Library](help:projects.import) instead. An accepted upload doesn't mean the file is safe for a particular printer.

## Keep a file longer

Unused files are removed after **30 days**. Choose **Pin** or **Pin to keep** to stop automatic removal. **Unpin** starts a fresh 30 days if nothing else needs the file.

If **Discard** isn't available, check the reason shown. You can unpin a pinned file. You can't discard a file here while a print needs it, a print's outcome is uncertain, or a print record or Library project keeps it.

## Undo a discard

Choose **Discard** and confirm to set an unused upload aside for removal. To undo it, open the file in **Print uploads** and choose **Recover** within **7 days**. Recovery starts a new 30-day period. Pin the file if you want to keep it longer.

After removal, you can't recover the file here. Open the list from **Print queue** if you have a bookmark from the old Workspace address. If the upload is missing, check you're using the profile that uploaded it. If the file was removed, upload it again from your own copy.
