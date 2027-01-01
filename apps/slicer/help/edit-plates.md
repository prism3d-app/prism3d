---
id: slicer.edit-plates
title: Edit plates and parts
---

After [opening a model](help:slicer.open-model), choose a plate in **Plates & parts** to see its parts. These edits change the open copy, not the file on your device or the original Library revision. A [saved toolpath](help:slicer.slice-preview#preview-a-saved-toolpath) has no editable parts; open the original model instead.

Use the plate selector above the model to switch plates. Open **Plates & parts** or press `[` to search by plate or part name across the document. Choose a matching plate to see its matching parts. Clear the search to see all rows. **Close** or **Escape** in the navigator returns you to the model and restores the previous **Setup** view.

## Manage plates

Choose **+ Plate** in **Plates & parts** to add an empty plate. Hover over a plate’s **…** button or activate it to open the menu beside the row. Use it to rename the plate or move it up or down. The plate number follows its position in the list; its parts and current slice result stay with it.

Choose **Lock** in the plate menu to mark it **Locked**, or **Unlock** to remove the mark. Locking doesn’t move parts, change your slicing settings or discard a slice result.

You can delete an empty plate directly. If a plate contains parts, Slicer asks before deleting it and its parts. The last plate can’t be deleted. Use **Undo** and **Redo** above the editor to reverse or repeat changes in the open file. Undo restores a deleted plate and its parts, not an old slice result.

## Add or move parts between plates

Choose **+ Part** to add models from your device or an exact Library revision to the selected plate. [Review any items that couldn’t be read](help:slicer.open-model#check-the-plates-and-parts) before continuing. A part’s **…** menu opens the same way and lets you remove it or move it to another plate. You can also drag its row onto a different plate. The part keeps its position relative to the build plate, and one undo step reverses the move on both plates. If Slicer can’t determine a file’s plate positions, it won’t guess them.

Moving a part into or out of a locked plate asks you to confirm. No other parts move and the plate stays locked. To move out to a new plate, choose **Move to another plate… → New plate**. **Cancel** or Escape leaves both plates unchanged.

## Lock individual parts

Open the **…** menu beside a part and choose **Lock** or **Unlock**. With the menu button focused, press **Enter** to open it, use the arrow keys to choose an action, then press **Enter**. **Escape** closes the menu without changing anything.

To lock or unlock several parts at once, hold **Shift** while selecting them and open the menu on one of the selected rows. For a mixed selection, **Lock** locks every selected part and **Unlock** unlocks every selected part. The menu on an unselected row changes only that part.

Part locks keep individual parts in place when you use [**Arrange** or automatic orientation](help:slicer.prepare-plate). They do not lock the plate, prevent you from dragging, moving, rotating or scaling parts by hand, or change an existing slice. A part keeps its lock if you move it to another plate. Copies start unlocked and can be locked independently. Use **Undo** or **Redo** to reverse or repeat a lock change in the open file.

## Move, rotate, or scale parts on a plate

Click a visible part to select it. Drag directly on its surface to move it along the plate without changing its height. If you drag a selected part, the whole selection moves together. Release to apply the move as one undo step, or press **Escape** to cancel. Drag empty space to orbit, or use **Pan** or the middle button to move the camera.

Choose **Move**, **Rotate**, or **Scale**. If only one editable part is on the plate, Slicer selects it for you. Otherwise, select a part in the list or on the plate. Hold **Shift** while selecting to add or remove parts from the selection. Use the on-plate handles, or type a value in the inspector and press **Enter**. **Escape** discards an unconfirmed value or cancels a drag. In **Move**, the arrow keys move the selection by 1 mm when the plate or a part row has focus; hold **Shift** for 10 mm.

Rotate and scale use the center of the whole selection. Scale shows both percentage and resulting dimensions; turn off **Uniform scale** to change one axis. **Reset** restores the placement from when you opened that Rotate or Scale tool. Each confirmed change is one **Undo** step.

Choose **Done** on the right to leave the tool without clearing your selection. Selecting a part does not change the **Global** scope in Print settings. To [change one part’s print settings](help:slicer.print-settings#change-one-part), choose its name in the **Edit** row on a supported profile.

## Copy parts on a plate

Select the parts to copy, then choose **Duplicate…** in the toolbar or **… → Copy…** on a selected row. **Duplicate…** also works without a selection when the plate has one editable part. Opening Copy from an unselected row copies just that part. Enter **Copies of each** to preview the new parts on the same plate. Every group is offset in the plate’s X direction; the parts keep their relative positions, rotations, and sizes. Copy does not look for room, move originals, or create a plate.

The preview flags possible overlaps with other parts, but it does not check print clearance. **Copy** adds the entire group as one **Undo** step. **Cancel** or **Escape** leaves the plate unchanged. Each copy can be moved or removed separately from the original. To let Slicer choose how many copies it can place on the reference bed, use [Fill the bed](help:slicer.prepare-plate#fill-the-bed-with-copies).

## Look around a plate

- Drag empty space to orbit, middle-drag to pan, and scroll to zoom. On a trackpad, drag empty space to orbit, slide two fingers to pan, and pinch to zoom.
- With the view focused, use the arrow keys to orbit, hold Shift to pan, and use + or − to zoom. **Views** (V) offers standard angles. **Fit** (Z) frames the plate between the open panels; **Reset** (0) also restores the default angle.
- Use `[` for **Plates & parts**, `]` for **Setup**, or Shift+H to hide and restore the side panel and print details together. Moving the camera briefly fades the side panel without moving the parts.

If 3D is unavailable or a plate is too large to draw, you can still check its parts, settings and warnings. For a 3D preview, use a current browser with WebGL2 enabled or a smaller model.

## Measure on a model

Choose **Measure** next to **Views** and choose what to pick:

- **Point** picks the clicked location on the model. Two points give their straight-line distance and, if both triangles define reliable planes, the smaller angle between those planes.
- **Edge** picks a nearby visible boundary or crease, not a diagonal inside a flat face. One mesh edge gives its segment length.
- **Face** picks a connected planar patch of the mesh. One face gives its area, excluding holes.
- **Rim** measures one circular outline at a time. Click the flat surface just beside a hole or round outer edge. Slicer highlights the whole rim and shows its approximate diameter. If the outline is incomplete, too coarse, or not circular enough, Slicer shows **Diameter unavailable**.

Change between Point, Edge, and Face between clicks to measure between different kinds of part. For edge and face picks, the distance uses the closest locations on the selected parts, not where you clicked. Two edges or two faces also give the smaller angle between them. A large face pair may not have a shortest-distance reading.

Readings are **Approximate** because they use the mesh rather than the original solid geometry. **Copy** includes the unit. Click again to start a new pair, **Clear** to remove the picks, or **Close** or Escape to leave Measure. Changing plates or opening another file clears the picks and closes the card. Measure never changes parts, their positions or the file. It is not available in toolpath preview or on some dense meshes.

## Next steps

[Orient and arrange your parts and check fit](help:slicer.prepare-plate), or [save the edited model to Library](help:slicer.save-work#save-edits-to-library). Part edits affect [which plates can be sliced on the server](help:slicer.slice-preview#slice-a-plate-on-your-server).
