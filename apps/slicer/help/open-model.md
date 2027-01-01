---
id: slicer.open-model
title: Open a file in Slicer
---

On a computer, sign in and choose **Workspace → Slicer**. You don't need a printer or a filament inventory.

- **From Library**: find a project, then choose a saved 3MF, STL, STEP, Prism3D CAD or text G-code (`.gcode`) revision. G-code is marked **Preview only**. The file name, project and revision are shown after it opens. If someone saves a newer revision meanwhile, Slicer still opens the one you chose. If that revision is unavailable, choose another one; Slicer won't substitute it.
- **From this device**: pick a model or supported text G-code (`.gcode`) file on your computer. Slicer opens a copy in this browser. Nothing is uploaded, added to Library or changed on your device.

From a [project's revision history](help:projects.revisions), choose **Open in Slicer** on the exact save you want. Browser **Back** returns to its row. If a different file is open in Slicer, close it before opening the selection.

Opening from Library does not create a save or edit the saved file. Select **Cancel** to stop either kind of open.

## Check the plates and parts

- **3MF** keeps its plates. For a PrusaSlicer project, Slicer uses the saved bed shape and part positions to recover its plates. Choose a plate to see its parts. If two settings files describe the same profile or parts, Slicer reads the Bambu Studio or OrcaSlicer file instead of the PrusaSlicer one. The warnings list skipped settings files by name.
- **STL** starts on one plate. **STEP** (`.step` or `.stp`) keeps the solid parts together on one plate, in their original positions.
- A **Prism3D CAD** file (`.cad`) needs a current saved shape. Each body appears as a separate part. If the shape is missing or out of date, [open and save the design in CAD](help:cad.start-design) first. Choose the design again in CAD; Slicer doesn't transfer it.

If Slicer can’t fully read a model, check the items it lists before choosing **Continue with warnings**. The editor can’t use those items; the original stays unchanged. **Cancel** closes the browser copy. After continuing, **Dismiss** hides the warning banner without clearing the warnings. Click the caution mark beside an affected part, or choose **Review items** in the status bar, to see the warnings again. **Back to plate** or Escape closes the review. STEP notes about small gaps or geometry left out can be dismissed separately.

Some 3MF files store extra settings in separate files. Slicer lists recognized files it can't use, such as embedded printer, filament and process presets, variable layer heights, pauses, filament sequences and cut settings. The warnings don't mean those settings have been applied or their commands run. If you need them, open the original 3MF in the slicer that created it.

OrcaSlicer **Precise Seam** helpers are listed as unreadable modifier settings. Slicer doesn't use them as ordinary modifiers or apply their seam rules.

If a triangle has no area, Slicer leaves it out. For a 3MF, the warning gives the object number, file path inside the 3MF and number of collapsed triangles. If the same shape appears several times, Slicer counts the triangles once and marks every affected copy. Check the shape in the original design and export it again before slicing.

You can inspect the plate and its parts. A sliced file has no parts to edit. Choose the original model for the plate view.

## Manage plates

Choose **+ Plate** in **Plates & parts** to add an empty plate. Hover over a plate’s **…** button or activate it to open the menu beside the row. Use it to rename the plate or move it up or down. The plate number follows its position in the list; its parts and current slice result stay with it.

Choose **Lock** in the plate menu to mark it **Locked**, or **Unlock** to remove the mark. Locking doesn’t move parts, change your slicing settings or discard a slice result.

You can delete an empty plate directly. If a plate contains parts, Slicer asks before deleting it and its parts. The last plate can’t be deleted. Use **Undo** and **Redo** above the editor to reverse or repeat changes in the open file. Undo restores a deleted plate and its parts, not an old slice result. These edits don’t change the file on your device or the original Library revision.

Choose **+ Part** to add models from your device or an exact Library revision to the selected plate. Review any items that couldn’t be read before continuing. A part’s **…** menu opens the same way and lets you remove it or move it to another plate. You can also drag its row onto a different plate. The part keeps its position relative to the build plate, and one undo step reverses the move on both plates. If Slicer can’t determine a file’s plate positions, it won’t guess them.

Moving a part into or out of a locked plate asks you to confirm. No other parts move and the plate stays locked. To move out to a new plate, choose **Move to another plate… → New plate**. **Cancel** or Escape leaves both plates unchanged.

## Lock individual parts

Open the **…** menu beside a part and choose **Lock** or **Unlock**. With the menu button focused, press **Enter** to open it, use the arrow keys to choose an action, then press **Enter**. **Escape** closes the menu without changing anything.

To lock or unlock several parts at once, hold **Shift** while selecting them and open the menu on one of the selected rows. For a mixed selection, **Lock** locks every selected part and **Unlock** unlocks every selected part. The menu on an unselected row changes only that part.

Part locks keep individual parts in place when you use **Arrange** or automatic orientation. They do not lock the plate, prevent you from dragging, moving, rotating or scaling parts by hand, or change an existing slice. A part keeps its lock if you move it to another plate. Copies start unlocked and can be locked independently. Use **Undo** or **Redo** to reverse or repeat a lock change in the open file.

You can edit and review the new arrangement now. Server slicing isn’t available for a plate with part changes yet: Slicer won’t upload the original in place of your edited plate.

## Save edits to Library

Open an editable 3MF from Library and make a change, then choose **Save revision**. Check the source revision and number of plates before confirming. The upload is the whole edited 3MF, not just the active plate or a sliced result. The earlier revision stays unchanged.

If you opened a Library STL, STEP, or CAD design, choose **Save 3MF…** to create a new file in the same project. The 3MF keeps a link to the source revision and its credit. If you opened a device file, choose an existing project or name a new one; Library does not create the project until you confirm. The file on your device stays unchanged.

If Slicer can keep the model but must omit something such as an old toolpath, the review lists it before you confirm. **Cancel** keeps editing without uploading. A Library file held by another editing session opens read-only. Use **Try editing** after the other session finishes; Slicer does not switch to a newer revision by itself.

## Recover unsaved changes

On a [remembered browser](help:settings.sign-in#personal-and-shared-browsers), Slicer keeps a local draft as you edit. Once you see **Draft kept in this browser**, you can reload or close the tab and return to Slicer with the same profile. Choose **Resume editing** to restore the plates, parts, and settings. **Not now** leaves the draft available until it expires, 24 hours after your last edit. Undo history and slice results are not recovered.

Recovery does not upload or save a Library revision. For Library files and parts, Slicer reads their original revisions again with your current access. It won't apply a draft over a newer Library revision or reopen parts you can no longer access. For a recovered Library file, choose **Start editing** to request the edit lock. If someone else holds that lock when you recover, the saved revision opens read-only and the draft stays in your browser.

[Discard changes](help:slicer.open-model#return-or-start-over) removes the draft. If this browser is shared or can't keep a draft, Slicer tells you the changes aren't kept. [Save the edited model to Library](help:slicer.open-model#save-edits-to-library) before leaving to keep them.

## Move, rotate, or scale parts on a plate

Click a visible part to select it. Drag directly on its surface to move it along the plate without changing its height. If you drag a selected part, the whole selection moves together. Release to apply the move as one undo step, or press **Escape** to cancel. Drag empty space to orbit, or use **Pan** or the middle button to move the camera.

Choose **Move**, **Rotate**, or **Scale**. If only one editable part is on the plate, Slicer selects it for you. Otherwise, select a part in the list or on the plate. Hold **Shift** while selecting to add or remove parts from the selection. Use the on-plate handles, or type a value in the inspector and press **Enter**. **Escape** discards an unconfirmed value or cancels a drag. In **Move**, the arrow keys move the selection by 1 mm when the plate or a part row has focus; hold **Shift** for 10 mm.

Rotate and scale use the center of the whole selection. Scale shows both percentage and resulting dimensions; turn off **Uniform scale** to change one axis. **Reset** restores the placement from when you opened that Rotate or Scale tool. Each confirmed change is one **Undo** step, and changes do not touch the source file.

## Turn parts to reduce supports

Select a part or a group of parts on the active plate, then choose **Reduce supports** or press **Shift+R**. Slicer shows an estimate before changing any placement. **Apply turn** turns the parts with a clear improvement and rests them on the plate without arranging their positions. Locked parts are skipped, and a locked plate is not turned. You can still use **Rotate** by hand.

The estimate compares the amount of downward-facing surface away from the plate. It does not measure support material or check print quality, fit, or clearance. Check the result before slicing. **Cancel** or **Escape** makes no change. **Undo** restores the previous orientations together. The change stays with the open file in this tab and invalidates only the edited plate’s slice result.

On a shorter toolbar, **Reduce supports** is under **More**. On the shortest toolbar that still shows labels, **Auto Orient** is there too. On a wide toolbar, both are labelled. The shortcuts stay **Shift+R** and **O**.

## Orient a part automatically

Select a part or a group of parts on the active plate, then choose **Auto Orient** or press **O**. Slicer turns the parts immediately. It tries orientations about X, Y, and Z, then rests each part on the plate without moving it sideways. There is no estimate and no confirmation.

If no orientation is clearly better, the part stays where it is and the status says so. Locked parts are skipped. A locked plate, or a selection with no unlocked part, is not turned. **Rotate by hand** opens Rotate, and **Back** closes that message. One **Undo** restores the previous orientations together. The result is not a slice. Check fit and clearance before slicing.

## Lay a part on a face

Choose **Lay on Face**, then pick a face. **Convex hull** is selected when the tool opens. The hull wraps the whole part, so a curved model can rest on a hull face. **Triangular facet** picks one triangle of the model, even when the surface around it is curved. Switching the choice clears a face you have not confirmed.

A blue outline shows the face under the pointer. Confirm **Lay on face**, or choose **Cancel** or press **Escape** to leave the placement unchanged. The picked point keeps its place on the plate and lands on the bed.

With the 3D plate or a placement tool focused, press **F** to start. On the plate, use the arrow keys to aim the cursor, **Space** to choose the face, and **Enter** to confirm. Tab to the choice to change it with the arrow keys. Use **Views** (V, or keys 1–6) to see another side.

A triangle the part cannot rest on does not move the part. The message says some of it would be below the plate. Choose **Choose again** to try another face. A triangle with no area does not move the part and does not show that message. Lay on Face works on one part at a time, including all of its pieces, and a plate or part lock doesn’t stop this manual edit. One **Undo** restores the previous placement. The edit stays with the open file in this tab and invalidates only that plate’s slice result.

## Copy parts on a plate

Select the parts to copy, then choose **Duplicate…** in the toolbar or **… → Copy…** on a selected row. **Duplicate…** also works without a selection when the plate has one editable part. Opening Copy from an unselected row copies just that part. Enter **Copies of each** to preview the new parts on the same plate. Every group is offset in the plate’s X direction; the parts keep their relative positions, rotations, and sizes. Copy does not look for room, move originals, or create a plate.

The preview flags possible overlaps with other parts, but it does not check print clearance. **Copy** adds the entire group as one **Undo** step. **Cancel** or **Escape** leaves the plate unchanged. Each copy can be moved or removed separately from the original.

## Arrange parts on a bed

Choose **Arrange** to move unlocked parts on the active plate. If parts are selected, only the unlocked selected parts move. Locked and unselected parts stay in place and take up space. A locked plate cannot be arranged. Arrange translates parts without rotating or scaling them.

Arrange uses the selected printer’s published outline and keep-outs. If no printer is selected, it uses the **Reference only** Snapmaker U1 footprint. If the selected printer’s build volume is unknown, Arrange leaves the parts alone rather than using the reference. It leaves at least 2 mm between the parts’ bounding rectangles. A part that the search cannot place stays where it was and is listed as unplaced. Arrange never adds another plate. Use **Undo** to reverse the entire arrangement in one step.

If parts are left unplaced, choose **Choose another plate…**. Slicer offers an unlocked existing plate if the whole group fits, or **Add plate and move** if the group fits on an empty reference plate. Other parts stay put. **Cancel** or **Escape** keeps the arrangement unchanged. Confirming the move is a separate **Undo** step; if the move created a plate, undoing it also removes that plate.

## Fill the bed with copies

Select the parts to copy, then choose **Fill the bed…** in the active plate’s **…** menu. Slicer shows dashed previews and the exact number of copies it can add on the **Reference only** Snapmaker U1 footprint. Existing parts stay in place, and locked parts are not copied. The preview does not verify fit on your printer.

Choose **Add copies** to add only the copies shown, or **Cancel** or **Escape** to leave the plate unchanged. One **Undo** removes the whole group. If the search reaches a placement or preview limit, more copies may fit than Slicer found. Fill never adds a second plate. Use **Copy…** or **Duplicate…** instead when you want to choose the number yourself.

## Choose a printer, build plate, and nozzle

Open **Settings** and choose a **Printer**, then a **Build plate** and a
**Nozzle**. These choices use the bundled [Prism3D hardware catalog](https://github.com/prism3d-app/prism3d-hardware-catalog).
You don’t need a connected printer, an internet lookup, or a slicing engine.
A suggested match from the file’s plate size is never chosen automatically.
Only cataloged parts known to fit appear as choices. Pick **I don’t know**
if you can’t identify your plate or nozzle.

The setup applies to the open document. Changing printers clears a plate or
nozzle that the catalog doesn’t confirm fits the new printer. **Undo** restores
the previous setup; **Reset hardware** clears all three choices. Neither action
moves any part. Settings supplied by the file and the server profile are shown
separately: choosing physical hardware does not set or replace a slicing profile.

See [Compare print settings](help:slicer.print-settings) to match terms like
**Wall loops** and **Perimeters** and check which values apply to a part.

## Check build volume before slicing

The status bar names the volume Slicer is checking. If you chose a printer,
Slicer checks the published volume when available. A printer with no published
envelope shows **Printer fit is unknown**. An unassigned plate can use the
reference: **Reference only** means
Slicer is using the stock Snapmaker U1 (0.4 mm) envelope from OrcaSlicer, not
checking a connected printer. Its printable area is 270 × 270 mm: X is
0.5–270.5 mm, Y is 1–271 mm, and Z is 0–270.05 mm. The plate coordinates start
at the machine origin `(0, 0, 0)`; the printable area begins slightly to the
right and behind it. The reference has no fixed cut-outs.

Parts outside the checked volume are marked **Outside** in the list and
highlighted in the plate view. Tab to the status at the bottom of the editor
to read whether slicing is blocked. Only the affected plate is blocked. Move,
rotate, scale, remove or undo the placement to clear the warning; Slicer
never moves parts for you. Other slicing requirements still apply, including
the current restriction on server slicing after part edits.

Fitting the reference is not evidence that a different or unknown printer can
print the plate. If the chosen profile is for a different target and Slicer
doesn’t have its geometry, it reports unknown fit rather than using the U1
limits. The check uses the placed printable model, not the preview grid. It
doesn’t check spacing, supports, brims, purge features or printer moves.

## Slice a plate on your server

To choose which approved engines appear for browser slicing, see [Choose browser slicing engines](help:slicer.browser-engines). Server slicing is a separate choice.

When your server offers a qualified slicing profile, select a plate and check the printer, nozzle, filament and process shown in **Settings**. Slicer uses the selected server profile, not settings embedded in the file. This first workflow accepts an STL or a plain, single-plate 3MF; unsupported model features are refused rather than silently removed.

Choose **Slice**, then **Slice on your Prism3D server**. Only that confirmation uploads the prepared plate and its slicing settings. It doesn't save them to Library or start a print. The server deletes temporary inputs and unsaved results 24 hours after the job ends.

Watch progress on the plate. **Cancel** stops a waiting or running job. When the slice finishes, **Preview** shows the model toolpath, not a printer simulation. **Download** retrieves the result even if the browser can't show its preview.

For a server slice, **Results** shows the selected plate’s reported print time, estimated filament use and engine warnings. **Unknown** means the engine didn’t provide a value. The filament total already includes any support and purge the engine reports separately. Slicer does not change spool inventory.

For a multi-plate model, **All sliced plates** in the Plates panel combines only the current slice results. The count shows how many of the model’s plates are included. An edited, out-of-date or expired slice is left out. If any included plate lacks a measurement, that part of the total is **Unknown**; the other measurements can still be shown. In preview, use **Plates** to reopen the panel if it’s hidden.

## Preview a saved toolpath

Choose a **Preview only** G-code revision from Library or choose a text G-code file **From this device**. While opening a preview, use **Back to Library** for a saved revision or **Back to files** for a device file to stop the read. **Open…** closes the preview so you can choose a different file.

Use the **First layer** and **Last layer** handles to show just the layers between them. Tab to a handle, then use the arrow keys or Home and End. The handles can meet to show one layer, but cannot cross. The range button above the view switches to just the last layer; press **Single layer** to show layers from the start again. The **Line type** key shows recognized purposes; unlabeled lines are shown as **Unclassified**. Orbiting, panning or fitting the view doesn't change the range.

In **Results → Line type**, clear a checkbox to hide that type of line. Select **Show all** to restore all line types at the current layer. These controls only change what you see; **Download** still retrieves the original file.

When a supported file identifies two filaments for every deposited move, choose **Color by → Filament** to see where each one is used. **Results** shows the filament color key. The colors identify filaments in the file, not actual spool colors, material, or inventory. **Filament** is not offered when the file doesn't identify two filaments reliably.

Choose **Color by → Speed** when a supported text G-code file supplies a reliable feed for every deposited move. **Results** shows up to five color bands in mm/s for the whole file, or one value if the commanded feed is constant. These are the speeds commanded by the file, not speeds measured at the printer or an estimate of print time. Travel keeps its own color. Changing color modes keeps your layer range, move, filters, and camera; filtering and stepping don't change the speed bands.

Previewing does not start a print, connect to a printer or change the file. For a Library revision, **Download** retrieves the original when you still have access. A device file is already on your computer, so there's no download or save action. If 3D is unavailable, you can still read the layer information.

Use **Move** to step through the last layer in the range while keeping the other layers in that range visible. The slider counts only deposited moves the preview can draw, in file order. Use the arrow keys for one move at a time, or Home and End to jump to the first or last move. Changing the last layer starts at its last move; changing the first layer keeps your current move.

**Travel** appears when the preview can draw explicit horizontal moves between deposits on the same layer. It doesn’t guess a path through homing, Z hops or extrusion changes. A travel line appears when you reach its following deposited move; it doesn’t add a number to the **Move** slider. If travel exceeds the preview limits, **Results** tells you it’s hidden and Slicer keeps all the deposited lines. If there are no eligible travel lines, there is no Travel toggle or limit message.

Preview supports a limited subset of planar text G-code, not every slicer or printer dialect. Filament coloring uses manual-tool-change comments from OrcaSlicer 2.5.5 files that otherwise fit this subset. Preview does not draw seams or interpret executable tool changes, pauses, arcs, or machine-specific commands. Binary G-code and toolpaths inside a 3MF cannot be previewed here. The preview also has size limits (including 16 MiB and 250,000 deposited lines). A preview is not a check that the file can be printed safely.

## Look around a plate

- Drag empty space to orbit, middle-drag to pan, and scroll to zoom. On a trackpad, drag empty space to orbit, slide two fingers to pan, and pinch to zoom.
- With the view focused, use the arrow keys to orbit, hold Shift to pan, and use + or − to zoom. **Views** (V) offers standard angles. **Fit** (Z) frames the plate between the open panels; **Reset** (0) also restores the default angle.
- **Show plates** and **Show settings** open the panels. Use `[` or `]` to toggle one, or Shift+H to hide or show both. A smaller window shows one at a time. Moving the camera briefly fades the panels, without moving the parts.

For a selected printer with a published build volume, the viewport shows the
printable outline at its actual size, the machine origin and axes, and any
published keep-outs. Choosing a build plate changes the surface label and its
appearance, not the dimensions, camera, or placement. If a surface has no
published finish that Slicer can display, it stays plain.

Without a published physical outline, the grid uses a known build area from
the file or a preview grid around the model. That grid is not a physical
printer assignment. Check the status bar for fit.

If 3D is unavailable or a plate is too large to draw, you can still check its parts, settings and warnings. For a 3D preview, use a current browser with WebGL2 enabled or a smaller model.

## Measure on a model

Choose **Measure** next to **Views** and choose what to pick:

- **Point** picks the clicked location on the model. Two points give their straight-line distance and, if both triangles define reliable planes, the smaller angle between those planes.
- **Edge** picks a nearby visible boundary or crease, not a diagonal inside a flat face. One mesh edge gives its segment length.
- **Face** picks a connected planar patch of the mesh. One face gives its area, excluding holes.
- **Rim** measures one circular outline at a time. Click the flat surface just beside a hole or round outer edge. Slicer highlights the whole rim and shows its approximate diameter. If the outline is incomplete, too coarse, or not circular enough, Slicer shows **Diameter unavailable**.

Change between Point, Edge, and Face between clicks to measure between different kinds of part. For edge and face picks, the distance uses the closest locations on the selected parts, not where you clicked. Two edges or two faces also give the smaller angle between them. A large face pair may not have a shortest-distance reading.

Readings are **Approximate** because they use the mesh rather than the original solid geometry. **Copy** includes the unit. Click again to start a new pair, **Clear** to remove the picks, or **Close** or Escape to leave Measure. Changing plates or opening another file clears the picks and closes the card. Measure never changes parts, their positions or the file. It is not available in toolpath preview or on some dense meshes.

## Save or download sliced plates

When a plate opened from Library finishes slicing on the server, choose **Save sliced file**. Check the source revision, plate and slicer settings, then choose **Save revision**. This saves the result in the source project without changing the original file or earlier slices. **Open in Library** takes you to the exact saved revision.

For a model opened from your device, choose **Save to Library…** after the server finishes slicing. Pick a project you can edit or name a new one. Confirm to save the source file and the sliced result together. Nothing is saved if you cancel, and the file on your device stays unchanged.

Slice the other plates you need before saving. When more than one plate is ready, you can choose the current plate or **Save all sliced plates**. A save includes only completed, current results. With a device model, the group shares one saved source file. You can save or download up to 16 results together; use individual plates for larger sets.

When Library has a previous result for the same prepared plate, **Compare slices** shows the engine build, settings, estimates, and checksums side by side. If an earlier engine build is no longer offered, the old result stays in Library but cannot be reproduced with the current catalog. If more than one earlier result matches, choose which history to continue. Saving adds a revision to the sliced file; it does not change the source or the earlier result.

Use **Download** if you only want the sliced files on your device. With multiple current results, choose one or download them together as a ZIP. Download does not save anything to Library. An out-of-date plate must be sliced again before saving or downloading. The preview size limit does not change the downloadable file.

## Return or start over

Choose **Discard changes**, then confirm to reset the open model without closing it. If you haven't saved the edited model to Library, Slicer returns to the device copy or exact Library revision you opened. After a confirmed save of the edited model to Library, it returns to that saved state instead, even if you started from a device file. Saving a sliced result alone does not change where Discard returns.

Discard clears the copy’s **Undo** and **Redo** history. It doesn’t write to the device file, save a Library revision, or fetch someone else's newer revision. **Cancel** keeps your changes and history.

A file stays open while you visit other sections in this tab. Choose its name in the sidebar to return. **Open…** closes the browser copy so you can choose another file. Reloading or closing the tab, signing out or changing profile also closes it.

On a phone, use [Library](help:projects.find-project) to browse saved projects. To use Slicer, widen the window or open it on a computer.

## If the file won't open

If a Library revision is damaged, **Download this revision** gets the same original file, if still available to you. For a device file, reconnect the drive if it moved or became unavailable. For damaged or blocked files, get a fresh export from a trusted source. For a large model, try fewer plates or a simpler mesh. A STEP file needs solids, not just surfaces, lines or points. If a solid can't be converted, export the model again rather than relying on an incomplete assembly.
