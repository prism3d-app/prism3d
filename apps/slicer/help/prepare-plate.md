---
id: slicer.prepare-plate
title: Orient and arrange parts, and check fit
---

Choose a plate in **Plates & parts**. Use the orientation tools to choose how parts sit on the bed, then **Arrange** to move them without turning them. Check the build volume before you continue. These actions edit or inspect the model; they don’t slice it or send a job to a printer.

## Turn parts to reduce supports

Select a part or a group of parts on the active plate, then choose **Reduce supports** or press **Shift+R**. Slicer shows an estimate before changing any placement. **Apply turn** turns the parts with a clear improvement and rests them on the plate without arranging their positions. Locked parts are skipped, and a locked plate is not turned. You can still use [**Rotate** by hand](help:slicer.edit-plates#move-rotate-or-scale-parts-on-a-plate).

The estimate compares the amount of downward-facing surface away from the plate. It does not measure support material or check print quality, fit, or clearance. Check the result before slicing. **Cancel** or **Escape** makes no change. **Undo** restores the previous orientations together. The edit invalidates only the edited plate’s slice result.

On a shorter toolbar, **Reduce supports** is under **More**. On the shortest toolbar that still shows labels, **Auto Orient** is there too. On a wide toolbar, both are labelled. The shortcuts stay **Shift+R** and **O**.

## Orient a part automatically

Select a part or a group of parts on the active plate, then choose **Auto Orient** or press **O**. Slicer turns the parts immediately. It tries orientations about X, Y, and Z, then rests each part on the plate without moving it sideways. There is no estimate and no confirmation.

If no orientation is clearly better, the part stays where it is and the status says so. Locked parts are skipped. A locked plate, or a selection with no unlocked part, is not turned. **Rotate by hand** opens Rotate, and **Back** closes that message. One **Undo** restores the previous orientations together. Check fit and clearance before slicing.

## Lay a part on a face

Choose **Lay on Face**, then pick a face. **Convex hull** is selected when the tool opens. The hull wraps the whole part, so a curved model can rest on a hull face. **Triangular facet** picks one triangle of the model, even when the surface around it is curved. Switching the choice clears a face you have not confirmed.

A blue outline shows the face under the pointer. Confirm **Lay on face**, or choose **Cancel** or press **Escape** to leave the placement unchanged. The picked point keeps its place on the plate and lands on the bed.

With the 3D plate or a placement tool focused, press **F** to start. On the plate, use the arrow keys to aim the cursor, **Space** to choose the face, and **Enter** to confirm. Tab to the choice to change it with the arrow keys. Use **Views** (V, or keys 1–6) to see another side.

A triangle the part cannot rest on does not move the part. The message says some of it would be below the plate. Choose **Choose again** to try another face. A triangle with no area does not move the part and does not show that message. Lay on Face works on one part at a time, including all of its pieces, and a plate or part lock doesn’t stop this manual edit. One **Undo** restores the previous placement. The edit invalidates only that plate’s slice result.

## Arrange parts on a bed

Choose **Arrange** to move unlocked parts on the active plate. If parts are selected, only the unlocked selected parts move. Locked and unselected parts stay in place and take up space. A locked plate cannot be arranged. Arrange translates parts without rotating or scaling them.

Arrange uses the selected printer’s published build volume, including its outline and keep-outs. If no printer is selected, it uses the **Reference only** Snapmaker U1 volume. If the selected printer’s build volume is unknown, Arrange leaves the parts alone rather than using the reference. It leaves at least 2 mm between the parts’ bounding rectangles. A part that the search cannot place stays where it was and is listed as unplaced. Arrange never adds another plate. Use **Undo** to reverse the entire arrangement in one step.

If parts are left unplaced, choose **Choose another plate…**. Slicer checks the whole group together against the same build volume that Arrange used. The dialog names that volume. If the group fits on an empty plate, Slicer offers **Add plate and move**. It also offers an unlocked existing plate if the group fits alongside the parts already there. If the group doesn’t fit even on an empty plate, neither move is offered. Other parts stay put. **Cancel** or **Escape** keeps the arrangement unchanged. Confirming the move is a separate **Undo** step; if the move created a plate, undoing it also removes that plate.

## Fill the bed with copies

Select the parts to copy, then choose **Fill the bed…** in the active plate’s **…** menu. Unlike **Arrange**, Fill always uses the **Reference only** Snapmaker U1 footprint, even if you selected another printer. Slicer shows dashed previews and the exact number of copies it can add. Existing parts stay in place, locked parts are not copied, and a locked plate cannot be filled. The preview does not verify fit on your printer.

Choose **Add copies** to add only the copies shown, or **Cancel** or **Escape** to leave the plate unchanged. One **Undo** removes the whole group. If the search reaches a placement or preview limit, more copies may fit than Slicer found. Fill never adds a second plate. [Copy or duplicate parts](help:slicer.edit-plates#copy-parts-on-a-plate) instead when you want to choose the number yourself.

## Choose a printer, build plate, and nozzle

Open **Setup** on the left and choose a **Printer**, then a **Build plate** and a
**Nozzle**. These choices use the bundled [Prism3D hardware catalog](https://github.com/prism3d-app/prism3d-hardware-catalog).
You don’t need a connected printer, an internet lookup, or a slicing engine.

In **Choose a printer**, select a brand to search just its models. Choose
**All** to search every brand without clearing what you typed.
A suggested match from the file’s plate size is never chosen automatically.
Only cataloged parts known to fit appear as replacement parts. **Diameter
only** uses a nominal size for [editing print settings](help:slicer.print-settings#edit-without-an-engine)
without assigning a replacement part. Pick **I don’t know** if you can’t
identify your plate or nozzle size.

The setup applies to the open document. Changing printers clears a plate or
nozzle that the catalog doesn’t confirm fits the new printer. **Undo** restores
the previous setup; **Reset hardware** clears all three choices. Neither action
moves any part. Settings supplied by the file and the server profile are shown
separately: choosing physical hardware does not set or replace a qualified
[server slicing profile](help:slicer.slice-preview#slice-a-plate-on-your-server).

See [Compare print settings](help:slicer.print-settings) to match terms like
**Wall loops** and **Perimeters** and check which values apply to a part.

## Check build volume before slicing

The status bar names the volume Slicer is checking. If you chose a printer,
Slicer checks the published volume when available. A printer with no published
envelope shows **Printer fit is unknown**. **Reference only** means Slicer is
using the stock Snapmaker U1 (0.4 mm) envelope from OrcaSlicer, not checking a
connected printer. Its printable area is 270 × 270 mm: X is 0.5–270.5 mm, Y is
1–271 mm, and Z is 0–270.05 mm. The plate coordinates start at the machine
origin `(0, 0, 0)`; the printable area begins slightly to the right and behind
it. The reference has no fixed cut-outs.

For a selected printer with a published build volume, the viewport shows the
printable outline at its actual size, the machine origin and axes, and any
published keep-outs. Choosing a build plate changes the surface label and its
appearance, not the dimensions, camera, or placement. If a surface has no
published finish that Slicer can display, it stays plain.

Without a published physical outline, the grid uses a known build area from
the file or a preview grid around the model. That grid is not a physical
printer assignment. Check the status bar for fit.

Parts outside the checked volume are marked **Outside** in the list and
highlighted in the plate view. Tab to the status at the bottom of the editor
to read whether slicing is blocked. Only the affected plate is blocked. Move,
rotate, scale, remove or undo the placement to clear the warning; Slicer
never moves parts for you. [Server slicing has other requirements](help:slicer.slice-preview#slice-a-plate-on-your-server),
including the current restriction on server slicing after part edits.

Fitting the reference is not evidence that a different or unknown printer can
print the plate. If the chosen profile is for a different target and Slicer
doesn’t have its geometry, it reports unknown fit rather than using the U1
limits. The check uses the placed printable model, not the preview grid. It
doesn’t check spacing, supports, brims, purge features or printer moves.
