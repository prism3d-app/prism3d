# Slicer Arrange and overflow

[Arrange (#1873)](https://github.com/prism3d-app/prism3d/issues/1873) is an
immediate plate placement action, not Auto Orient, Reduce supports, or
Fill the bed. With no selection it works on unlocked printable parts on
the active plate; otherwise it works on the unlocked selected parts.
Arrange refuses a locked plate and doesn't modify another plate.

The browser worker projects every printable occurrence, not just the
selected ones. It uses the applied transform and plate-local origin, then
combines the placed leaf bounds of each occurrence. That includes every
body of a component assembly. Geometry without a verified origin or
bounds is refused rather than treated as free space.

With a selected printer, the packer receives the same
[catalog volume](../../apps/slicer/web/src/physical-target/sources.md#what-the-projection-means)
as the [edit-time fit check](../../apps/slicer/web/src/physical-target/volume-fit.ts).
This checks published geometry, not live equipment or dispatch readiness.
Selecting hardware by itself does not move
any parts. If the selected printer has no published geometry, Arrange
reports that and does nothing. Without a printer selection, Arrange uses
the [Snapmaker U1 reference volume](../../apps/slicer/web/src/physical-target/sources.md#editor-reference-snapmaker-u1)
and labels it Reference only.

The packer checks both triangles of the translated bounding rectangle
against the volume outline and exclusions. Only XY translation changes.
It keeps at least 2 mm between bounding rectangles, independent of the
printer, nozzle, or slicing engine.

Candidates try the larger footprints first, breaking ties in document
order. For each footprint, the search tries boundary and obstacle anchors
from front to back and left to right. Locked parts, unselected parts and
not-yet-placed parts reserve their current footprints. An unplaced
occurrence stays at its old position; a later successful move can free
space for one retry. Bounds and search work are capped. This is a
conservative search, not proof that an unplaced shape could not fit.

Before applying the result, the editor checks that the document,
including the hardware setup, and the initiating selection are still
current.
All accepted moves use one existing `position-parts` edit. Undo
restores them together, and the 3MF writer saves the moved occurrences.
Unplaced parts are reported without silently creating a plate.

## Offer another plate

**Choose another plate…** ([#1876](https://github.com/prism3d-app/prism3d/issues/1876))
stages transfers of the complete unplaced group without editing the document.
It uses the volume from Arrange to check the group on an empty plate
first. If that fails, it doesn't offer to add a plate. Otherwise it can
also offer the first unlocked, compatible existing plate on which the
whole group fits. Resident parts reserve their current bounds; incoming
parts don't reserve their positions on the source plate.

Confirming either option commits the exact tested layout and the part
transfers together. This preserves occurrence IDs, carries the moved parts'
local settings, and never moves parts already on the destination. The
previous Arrange is a separate history entry. One Undo returns the group
and removes the plate if that confirmation added it. A document edit
(including a hardware switch followed by Undo), lost write access, or
cancellation prevents applying the proposal.

## Fill the bed with copies

[Fill the bed (#1957)](https://github.com/prism3d-app/prism3d/issues/1957)
uses the active plate menu. It requires an explicit selection and copies
only unlocked printable parts. All existing printable bounds, including
those of the selected originals, are obstacles. The worker takes turns
among the selected shapes, using the U1 reference footprint and the same
candidate anchors and clearance as Arrange. It searches in XY without
changing the source orientation or height.

The candidate budget and existing copy cap bound the worker's result.
The editor then keeps only the prefix it can actually show, including
the reference grid and dashed copy outlines in the draw check. The
panel distinguishes no room found from missing geometry and a search
that ended early. An early result can still be confirmed if it shows
verified copies; it doesn't claim to have found the maximum.

The preview uses the exact reference outline that the worker checked.
Only confirmation allocates new occurrence IDs, copies applicable part
settings, and records the shown placements as one undoable edit. Cancel,
Escape, a changed selection or plate, and lost write access leave the
document unchanged. Ordinary Copy and Duplicate do not use this search.
