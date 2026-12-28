---
id: slicer.open-model
title: Open a file in Slicer
---

On a computer, sign in and choose **Workspace → Slicer**. You don't need a printer or a filament inventory.

- **From Library**: find a project, then choose a saved 3MF, STL, STEP or Prism3D CAD revision. The file name, project and revision are shown after it opens. If someone saves a newer revision meanwhile, Slicer still opens the one you chose. If that revision is unavailable, choose another one; Slicer won't substitute it.
- **From this device**: pick a file on your computer. Slicer opens a copy in this browser. Nothing is uploaded, added to Library or changed on your device.

Opening from Library does not create a save or edit the saved file. Select **Cancel** to stop either kind of open.

## Check the plates and parts

- **3MF** keeps its plates. Choose a plate to see its parts.
- **STL** starts on one plate. **STEP** (`.step` or `.stp`) keeps the solid parts together on one plate, in their original positions.
- A **Prism3D CAD** file (`.cad`) needs a current saved shape. Each body appears as a separate part. If the shape is missing or out of date, [open and save the design in CAD](help:cad.start-design) first. Choose the design again in CAD; Slicer doesn't transfer it.

Check any warnings before using a model. A part may be missing some of its shape, or painting, modifiers or settings may not have been read. Notes tell you about small gaps and geometry left out of a STEP file. **Dismiss** hides the message, not the warning mark on an affected part.

You can inspect the plate and its parts. Slicer doesn't yet edit, save, slice or print these files. A G-code file (`.gcode` or `.bgcode`) or a 3MF with only toolpaths has no parts to edit. Choose the original model instead.

## Look around a plate

- Drag to orbit, middle-drag to pan, and scroll to zoom. On a trackpad, drag to orbit, slide two fingers to pan, and pinch to zoom.
- With the view focused, use the arrow keys to orbit, hold Shift to pan, and use + or − to zoom. **Views** (V) offers standard angles. **Fit** (Z) frames the plate between the open panels; **Reset** (0) also restores the default angle.
- **Show plates** and **Show settings** open the panels. Use `[` or `]` to toggle one, or Shift+H to hide or show both. A smaller window shows one at a time. Moving the camera briefly fades the panels, without moving the parts.

The grid uses the build area from the file when its location is known. Otherwise it is a reference around the model, not a printer size or a check that the parts fit. **Settings** shows what was read from the file; it is not an active slicing profile.

If 3D is unavailable or a plate is too large to draw, you can still check its parts, settings and warnings. For a 3D preview, use a current browser with WebGL2 enabled or a smaller model.

## Return or start over

A file stays open while you visit other sections in this tab. Choose its name in the sidebar to return. **Open…** closes the browser copy so you can choose another file. Reloading or closing the tab, signing out or changing profile also closes it.

On a phone, use [Library](help:projects.find-project) to browse saved projects. To use Slicer, widen the window or open it on a computer.

## If the file won't open

If a Library revision is damaged, **Download this revision** gets the same original file, if still available to you. For a device file, reconnect the drive if it moved or became unavailable. For damaged or blocked files, get a fresh export from a trusted source. For a large model, try fewer plates or a simpler mesh. A STEP file needs solids, not just surfaces, lines or points. If a solid can't be converted, export the model again rather than relying on an incomplete assembly.
