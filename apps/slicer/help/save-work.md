---
id: slicer.save-work
title: Save or recover Slicer work
---

Save an edited 3MF to keep the plates and parts you can edit, or save a sliced file to keep the output of a server slice. A draft is only for resuming unsaved edits in this browser; it isn’t a Library save or part of a server backup.

## Save edits to Library

Open an editable 3MF from Library and make a change, then choose **Save revision**. Check the source revision and number of plates before confirming. The upload is the whole edited 3MF, not just the active plate or a sliced result. The earlier revision stays unchanged.

If you opened a Library STL, STEP, or CAD design, choose **Save 3MF…** to create a new file in the same project. The 3MF keeps a link to the source revision and its credit. If you opened a device file, choose an existing project or name a new one; Library does not create the project until you confirm. The file on your device stays unchanged.

If Slicer can keep the model but must omit something such as an old toolpath, the review lists it before you confirm. **Cancel** keeps editing without uploading. A Library file held by another editing session opens read-only. Use **Try editing** after the other session finishes; Slicer does not switch to a newer revision by itself.

After Library confirms the save, that 3MF is the starting point for [discarding later edits](help:slicer.save-work#return-or-start-over). To reopen a particular save, choose **Open in Slicer** on its row in [the project’s revision history](help:projects.revisions).

## Save or download sliced plates

When a plate opened from Library finishes [slicing on the server](help:slicer.slice-preview#slice-a-plate-on-your-server), choose **Save sliced file**. Check the source revision, plate and slicer settings, then choose **Save revision**. This saves the result in the source project without changing the original file or earlier slices. **Open in Library** takes you to the exact saved revision.

For a model opened from your device, choose **Save to Library…** after the server finishes slicing. Pick a project you can edit or name a new one. Confirm to save the source file and the sliced result together. Nothing is saved if you cancel, and the file on your device stays unchanged.

Slice the other plates you need before saving. When more than one plate is ready, you can choose the current plate or **Save all sliced plates**. A save includes only completed, current results. With a device model, the group shares one saved source file. You can save or download up to 16 results together; use individual plates for larger sets.

When Library has a previous result for the same prepared plate, **Compare slices** shows the engine build, settings, estimates, and checksums side by side. If an earlier engine build is no longer offered, the old result stays in Library but cannot be reproduced with the current catalog. If more than one earlier result matches, choose which history to continue. Saving adds a revision to the sliced file; it does not change the source or the earlier result.

Use **Download** if you only want the sliced files on your device. With multiple current results, choose one or download them together as a ZIP. Download does not save anything to Library. An out-of-date plate must be sliced again before saving or downloading. The preview size limit does not change the downloadable file. To inspect a saved G-code revision later, [open it as a toolpath preview](help:slicer.slice-preview#preview-a-saved-toolpath).

## Recover unsaved changes

On a [remembered browser](help:settings.sign-in#personal-and-shared-browsers), Slicer keeps a local draft as you edit. Once you see **Draft kept in this browser**, you can reload or close the tab and return to Slicer with the same profile. Choose **Resume editing** to restore the plates, parts, and settings. **Not now** leaves the draft available until it expires, 24 hours after your last edit. Undo history and slice results are not recovered.

Recovery does not upload or save a Library revision. For Library files and parts, Slicer reads their original revisions again with your current access. It won’t apply a draft over a newer Library revision or reopen parts you can no longer access. For a recovered Library file, choose **Start editing** to request the edit lock. If someone else holds that lock when you recover, the saved revision opens read-only and the draft stays in your browser.

[Discard changes](help:slicer.save-work#return-or-start-over) removes the draft. If this browser is shared or can’t keep a draft, Slicer tells you the changes aren’t kept. [Save the edited model to Library](help:slicer.save-work#save-edits-to-library) before leaving to keep them.

## Return or start over

Choose **Discard changes**, then confirm to reset the open model without closing it. If you haven’t saved the edited model to Library, Slicer returns to the device copy or exact Library revision you opened. After a confirmed save of the edited model to Library, it returns to that saved state instead, even if you started from a device file. Saving a sliced result alone does not change where Discard returns.

Discard clears the copy’s **Undo** and **Redo** history. It doesn’t write to the device file, save a Library revision, or fetch someone else’s newer revision. **Cancel** keeps your changes and history.

A file stays open while you visit other sections in this tab. Choose its name in the sidebar to return. **Open…** closes the browser copy so you can choose another file. Reloading or closing the tab, signing out or changing profile also closes it.
