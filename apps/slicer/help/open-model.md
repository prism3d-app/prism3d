---
id: slicer.open-model
title: Open a file in Slicer
---

On a computer, sign in and choose **Workspace → Slicer**. You don’t need a printer or a filament inventory. On a phone, use [Library](help:projects.find-project) to browse saved projects. To use Slicer, widen the window or open it on a computer.

- **From Library**: find a project, then choose a saved 3MF, STL, STEP, Prism3D CAD or text G-code (`.gcode`) revision. The file name, project and revision are shown after it opens. If someone saves a newer revision meanwhile, Slicer still opens the one you chose. If that revision is unavailable, choose another one; Slicer won’t substitute it.
- **From this device**: pick a model or supported text G-code (`.gcode`) file on your computer. Slicer opens a copy in this browser. Nothing is uploaded, added to Library or changed on your device.

From a [project’s revision history](help:projects.revisions), choose **Open in Slicer** on the exact save you want. Browser **Back** returns to its row. If a different file is open in Slicer, close it before opening the selection.

Opening from Library does not create a save or edit the saved file. Select **Cancel** to stop either kind of open. G-code is marked **Preview only** in Library. To inspect it, see [Preview a saved toolpath](help:slicer.slice-preview#preview-a-saved-toolpath). To change plates or parts, open the original model instead.

## Check the plates and parts

- **3MF** keeps its plates. For a PrusaSlicer project, Slicer uses the saved bed shape and part positions to recover its plates. Choose a plate to see its parts. If two settings files describe the same profile or parts, Slicer reads the Bambu Studio or OrcaSlicer file instead of the PrusaSlicer one. The warnings list skipped settings files by name.
- **STL** starts on one plate. **STEP** (`.step` or `.stp`) keeps the solid parts together on one plate, in their original positions.
- A **Prism3D CAD** file (`.cad`) needs a current saved shape. Each body appears as a separate part. If the shape is missing or out of date, [open and save the design in CAD](help:cad.start-design) first. Choose the design again in CAD; Slicer doesn’t transfer it.

If Slicer can’t fully read a model, check the items it lists before choosing **Continue with warnings**. The editor can’t use those items; the original stays unchanged. **Cancel** closes the browser copy. After continuing, **Dismiss** hides the warning banner without clearing the warnings. Click the caution mark beside an affected part, or choose **Review items** in the status bar, to see the warnings again. **Back to plate** or Escape closes the review. STEP notes about small gaps or geometry left out can be dismissed separately.

Some 3MF files store extra settings in separate files. Slicer lists recognized files it can’t use, such as embedded printer, filament and process presets, variable layer heights, pauses, filament sequences and cut settings. The warnings don’t mean those settings have been applied or their commands run. If you need them, open the original 3MF in the slicer that created it.

OrcaSlicer **Precise Seam** helpers are listed as unreadable modifier settings. Slicer doesn’t use them as ordinary modifiers or apply their seam rules.

If a triangle has no area, Slicer leaves it out. For a 3MF, the warning gives the object number, file path inside the 3MF and number of collapsed triangles. If the same shape appears several times, Slicer counts the triangles once and marks every affected copy. Check the shape in the original design and export it again before slicing.

## If the file won't open

If a Library revision is damaged, **Download this revision** gets the same original file, if still available to you. For a device file, reconnect the drive if it moved or became unavailable. For damaged or blocked files, get a fresh export from a trusted source. For a large model, try fewer plates or a simpler mesh. A STEP file needs solids, not just surfaces, lines or points. If a solid can’t be converted, export the model again rather than relying on an incomplete assembly.

## After opening a model

- [Edit plates and parts](help:slicer.edit-plates): add, move, lock, copy or measure parts.
- [Orient and arrange parts, and check fit](help:slicer.prepare-plate): lay a part on a face, make room on the bed or check the build volume.
- [Slice a plate and preview the toolpath](help:slicer.slice-preview): use a qualified server profile or inspect layers and moves in a saved toolpath.
- [Save or recover Slicer work](help:slicer.save-work): save an edited 3MF or sliced output, or resume a local draft.

## Choose a printer, build plate, and nozzle

[Choose hardware and check fit](help:slicer.prepare-plate#choose-a-printer-build-plate-and-nozzle). The physical hardware choice is separate from the slicing profile.

## Slice a plate on your server

[Check which plates your server can slice and start a slice](help:slicer.slice-preview#slice-a-plate-on-your-server).

## Save edits to Library

[Save the whole edited 3MF to Library](help:slicer.save-work#save-edits-to-library), not just the active plate.

## Recover unsaved changes

[Resume a draft on the same remembered browser](help:slicer.save-work#recover-unsaved-changes), or save to Library before leaving a shared browser.
