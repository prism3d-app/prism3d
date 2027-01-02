---
id: slicer.slice-preview
title: Slice a plate and preview the toolpath
---

Use a qualified server profile to slice an eligible model, or [open an existing G-code file](help:slicer.open-model) to inspect its toolpath without slicing. Neither workflow starts a print.

## Slice a plate on your server

In **Print settings**, choose a qualified **Server profile** and check the printer, nozzle, filament and process it lists. **Setup** shows the engine and where it runs. Slicer uses the selected profile, not settings embedded in the file. [Choosing hardware and checking physical fit](help:slicer.prepare-plate#check-build-volume-before-slicing) does not supply or qualify a profile.

In both Workspace and Workshop, you can slice, preview, save and download without connecting or syncing a printer.

- If the server doesn’t offer a qualified profile or you selected a plate added in this session, the server **Slice** button isn’t offered. If profiles are offered but none is selected, choose one first.
- Select a source plate without part edits. Server slicing isn’t available for an edited plate yet: Slicer won’t upload the original in place of your edited plate. You can [save the edited model to Library](help:slicer.save-work#save-edits-to-library), but a saved model still has to meet the server’s input requirements when opened again.
- Wait for the fit check to finish. If parts are outside the checked volume, fix their placement before slicing. Server slicing accepts an STL or a plain, single-plate 3MF; unsupported features are refused rather than silently removed.

Choose **Slice**, then **Slice on your Prism3D server**. Only that confirmation uploads the prepared plate and its slicing settings. It doesn’t save them to Library or start a print. The server deletes temporary inputs and unsaved results 24 hours after the job ends.

Watch progress on the plate. **Cancel** stops a waiting or running job. When a supported result finishes, **Preview** shows the model toolpath, not a printer simulation. **Download** retrieves the result even if the browser can’t show its preview. To keep the output, see [Save or download sliced plates](help:slicer.save-work#save-or-download-sliced-plates).

For a server slice, **Results** shows the selected plate’s reported print time, estimated filament use and engine warnings. **Unknown** means the engine didn’t provide a value. The filament total already includes any support and purge the engine reports separately. Slicer does not change spool inventory.

For a multi-plate model, **All sliced plates** in **Plates & parts** combines only the current slice results. The count shows how many of the model’s plates are included. An edited, out-of-date or expired slice is left out. If any included plate lacks a measurement, that part of the total is **Unknown**; the other measurements can still be shown. In preview, use **Plates** to reopen the panel if it’s hidden.

[Choose browser slicing engines](help:slicer.browser-engines) describes a separate setting; neither preparing a plate nor choosing a server profile installs a browser engine.

## Preview a saved toolpath

Choose a **Preview only** G-code revision from Library or choose a text G-code file **From this device**. While opening a preview, use **Back to Library** for a saved revision or **Back to files** for a device file to stop the read. **Open…** closes the preview so you can choose a different file.

Previewing does not start a print, connect to a printer or change the file. For a Library revision, **Download** retrieves the original when you still have access. A device file is already on your computer, so there’s no download or save action. If 3D is unavailable, you can still read the layer information.

## Inspect layers and moves

Use the **First layer** and **Last layer** handles to show just the layers between them. Tab to a handle, then use the arrow keys or Home and End. The handles can meet to show one layer, but cannot cross. The range button above the view switches to just the last layer; press **Single layer** to show layers from the start again. Orbiting, panning or fitting the view doesn’t change the range.

Use **Move** to step through the last layer in the range while keeping the other layers in that range visible. The slider counts only deposited moves the preview can draw, in file order. Use the arrow keys for one move at a time, or Home and End to jump to the first or last move. Changing the last layer starts at its last move; changing the first layer keeps your current move.

**Travel** appears when the preview can draw explicit horizontal moves between deposits on the same layer. It doesn’t guess a path through homing, Z hops or extrusion changes. A travel line appears when you reach its following deposited move; it doesn’t add a number to the **Move** slider. If travel exceeds the preview limits, **Results** tells you it’s hidden and Slicer keeps all the deposited lines. If there are no eligible travel lines, there is no Travel toggle or limit message.

## Filter or color the toolpath

The **Line type** key shows recognized purposes; unlabeled lines are shown as **Unclassified**. In **Results → Line type**, clear a checkbox to hide that type of line. Select **Show all** to restore all line types at the current layer. These controls only change what you see; **Download** still retrieves the original file.

When a supported file identifies two filaments for every deposited move, choose **Color by → Filament** to see where each one is used. **Results** shows the filament color key. The colors identify filaments in the file, not actual spool colors, material, or inventory. **Filament** is not offered when the file doesn’t identify two filaments reliably.

Choose **Color by → Speed** when a supported text G-code file supplies a reliable feed for every deposited move. **Results** shows up to five color bands in mm/s for the whole file, or one value if the commanded feed is constant. These are the speeds commanded by the file, not speeds measured at the printer or an estimate of print time. Travel keeps its own color. Changing color modes keeps your layer range, move, filters, and camera; filtering and stepping don’t change the speed bands.

## What preview can show

Preview supports a limited subset of planar text G-code, not every slicer or printer dialect. Filament coloring uses manual-tool-change comments from OrcaSlicer 2.5.5 files that otherwise fit this subset. Preview does not draw seams or interpret executable tool changes, pauses, arcs, or machine-specific commands. Binary G-code and toolpaths inside a 3MF cannot be previewed here. The preview also has size limits (including 16 MiB and 250,000 deposited lines). A preview is not a check that the file can be printed safely.
