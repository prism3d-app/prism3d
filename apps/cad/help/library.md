---
id: cad.library
title: Save and export CAD designs
---

Keep the editable `.cad` in Library. To prepare a print, open a revision with a current saved shape in Slicer, or export a separate model file such as a 3MF for the bodies you want. An edit, save, export or open in Slicer doesn't start a print.

## Start from a STEP file

Choose a `.step` or `.stp` file under **From this device**. You can cancel while CAD reads the file. Before you continue, review the units declared in the file, the overall size in millimeters and the solids CAD found.

Choose **Edit on top** to make those solids the fixed first step of a new design. The original sizes and feature history aren't editable, but you can add new steps. If the file contains only open surfaces, join them into a solid in the app that made the file and export it again.

**Save** creates a Prism3D `.cad` design in Library. It never writes to the STEP file. The imported original stays with the design.

## Save a new design

1. Choose **Save**.
2. Name the design. This also becomes its filename.
3. Choose **Existing project** and a project you can edit, or **New project** and name it.
4. Confirm. A new project isn't created before that.

The whole design becomes revision 1 in Library, and CAD shows its project and **Saved to Library**. The project's history says **Created here**, unless the design began as a file from your device.

If CAD says **Could not save**, your edits are still open. Choose **Try again**, or **Keep editing** and save later. If the connection dropped during the save, CAD checks whether Library already received it before trying to save again.

## Save changes as a revision

When a design from Library has changed, CAD shows **Unsaved changes**. Choose **Save revision** to save in the same project under the same filename. The revision you changed stays in the project's history, and the new one shows which revision it came from.

If a newer revision already exists, CAD asks **Start a new branch?**

- **Save branch** keeps both. Yours becomes a new revision, and CAD shows which one it branched from.
- **Cancel** saves nothing. Your changes stay in the open design.

CAD can't save your revision while someone else holds the edit lock or if you no longer have permission to edit the project. Saving the editable steps doesn't guarantee a current shape: if the model shows **Out of date** or a step has failed, [update or repair the design](help:cad.updating) before saving a revision for Slicer.

## Export a design

Export writes a separate file; it doesn't replace the editable `.cad`.

1. Choose **More → Export…**.
2. Choose the **Format**. CAD starts on 3MF, or on the format you last downloaded in this browser.
3. Under **Bodies**, choose **All bodies** or only the ones you want. Select at least one.
4. For 3MF and STL, choose the **Units** and the **Mesh detail**. **Fine** follows round surfaces most closely and makes the largest file. **Coarse** makes the smallest. STEP needs neither, because it isn't made of triangles.
5. Choose **Download** to keep a device copy, or **Save to project** to keep an export in the design's Library project. The file takes the design's name.

| Format | What it keeps |
| --- | --- |
| **3MF** | Each body and its name separately, with the unit you chose. Use it for a slicer. |
| **STL** | All chosen bodies as one list of triangles, without names or a unit. Tell the receiving program which unit you chose. |
| **STEP** | Exact solids in millimeters. Use it for another CAD program. It isn't available if the design was cut from a downloaded mesh. |

Check the source shown in the dialog. If a Library design has **Unsaved changes**, CAD reopens the exact saved revision you were editing and labels it **Last saved result**. It doesn't use your unsaved changes or switch to a newer revision. To export your changes, rebuild and **Save revision** first. A design that was never saved can download an export from the built model in view.

**Save to project** requires a saved source design and permission to write to its project. The first export in a format creates a file beside the design; later exports of that name add revisions to the same file. The dialog shows which revision was saved. Its Library history names the source `.cad` revision and records your export settings where applicable.

CAD prepares the export in the dialog, so a large model may take a moment. It needs a result with bodies and won't offer export for a **View only** design that needs a newer version. If CAD says a mesh **isn’t watertight**, you can still download it, but a slicer may leave gaps or refuse it. Try another **Mesh detail** and inspect the result before using it.

## Open a saved revision in Slicer

1. In Library, find the project's [revision history](help:projects.revisions). Choose the exported model revision you just saved, or the `.cad` revision itself if it has a current saved shape.
2. Choose **Open in Slicer** on that revision's row. Slicer opens that exact revision, not a newer one and not the unsaved model in CAD. Each body of a `.cad` appears as a separate part.
3. If Slicer reports that a `.cad` shape is missing or out of date, return to CAD and choose the design there. [Update or repair it](help:cad.updating), save and open the new revision in Slicer. **Open in CAD** from the Slicer warning takes you to CAD but doesn't transfer the file.

See [Open a file in Slicer](help:slicer.open-model) to check the parts and prepare the plate. Opening the file doesn't slice it, queue it or start a print.

## When someone else is editing

One person can edit a saved design at a time, in one tab. If someone else has it open for editing, CAD shows **Read only**. You can view the saved revision you opened, not their unsaved changes, and download the original if you have access.

When they've finished, CAD tells you if a newer revision is available. Choose **Start editing** to open the newest revision, or continue your own unsaved changes if you already have them open. CAD doesn't switch revisions on its own.

- Closing a design or leaving it idle for 30 minutes lets others edit it. There's no way to take over the lock sooner.
- If someone else starts after your lock expires, your unsaved changes stay in the browser. Wait until they've finished before saving.
- If you're holding the lock in another tab or on another device, finish and close the design there first.

## Keep a design open

The design stays open while you use other sections. Choose its name in the sidebar to go back to it. Choose **Open…** to close it and return to the start screen.

Reloading or closing the tab, signing out or switching profile closes the design. Opening a device file doesn't overwrite it. Save to Library to keep an editable revision.

## Go on with unsaved work

On a [remembered browser](help:settings.sign-in#personal-and-shared-browsers), CAD keeps a local draft as you edit, including changes to a design from Library. Open CAD in the same browser with the same profile to recover it. A design you haven't changed isn't kept.

On a shared browser, unsaved changes are only in the open tab. [Save the design](help:cad.library#save-a-new-design) or [save a revision](help:cad.library#save-changes-as-a-revision) before closing or reloading the tab, signing out, or letting your session expire. CAD won't offer a draft when you return.

1. Open CAD. **Not saved yet** lists your unsaved designs, the last edited first. For a design from Library it also shows the project and revision you changed.
2. Choose **Open** to go on with one, or **Discard** to delete it. You can't undo discarding; Library revisions are unaffected.

If a reload or a closed tab interrupted changes to a design from Library, CAD asks **Resume your changes?** when you come back. It also asks when you open that same revision from Library. **Not now** keeps the changes in the list. A draft isn't a Library save and doesn't grant access to the source or let you bypass an edit lock.

- A design leaves the list once saved. If another tab changed it too, that version stays.
- Browser data settings can remove drafts. Clearing the browser's data does, and so does closing a private window. Safari can also delete them after seven days of use without a visit to this site.
- **This browser can’t keep your changes** means its storage is full or turned off. Keep the tab open and save to Library if you can.
