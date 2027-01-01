# Slicer Arrange on the reference bed

[Arrange (#1873)](https://github.com/prism3d-app/prism3d/issues/1873) is an
immediate plate placement action, not Auto Orient, Reduce supports, or
Fill the bed. With no selection it works on unlocked printable parts on
the active plate; otherwise it works on the unlocked selected parts. It
doesn't modify another plate.

The browser worker projects every printable occurrence, not just the
selected ones. It uses the applied transform and plate-local origin, then
combines the placed leaf bounds of each occurrence. That includes every
body of a component assembly. Geometry without a verified origin or
bounds is refused rather than treated as free space.

The packer receives the same [Snapmaker U1 reference volume](../../apps/slicer/web/src/physical-target/sources.md#editor-reference-snapmaker-u1)
as the edit-time fit check. It checks both triangles of the translated
bounding rectangle against the volume outline and exclusions. Only XY
translation changes. It keeps at least 2 mm between bounding rectangles,
independent of the printer, nozzle, or slicing engine.

Candidates try the larger footprints first, breaking ties in document
order. For each footprint, the search tries boundary and obstacle anchors
from front to back and left to right. Locked parts, unselected parts and
not-yet-placed parts reserve their current footprints. An unplaced
occurrence stays at its old position; a later successful move can free
space for one retry. Bounds and search work are capped. This is a
conservative search, not proof that an unplaced shape could not fit.

Before applying the result, the editor checks that the plate, its
placements and locks, and the initiating selection are still current.
All accepted moves use one existing `position-parts` edit. Undo
restores them together, and the 3MF writer saves the moved occurrences.
Unplaced parts are reported without silently creating a plate.

## Offer another plate

**Choose another plate…** ([#1876](https://github.com/prism3d-app/prism3d/issues/1876))
stages transfers of the complete unplaced group without editing the document.
It checks the group on an empty reference plate first. If that fails, it
doesn't offer to add a plate. Otherwise it can also offer the first unlocked,
compatible existing plate on which the whole group fits. Resident parts
reserve their current bounds; incoming parts don't reserve their positions
on the source plate.

Confirming either option commits the exact tested layout and the part
transfers together. This preserves occurrence IDs, carries the moved parts'
local settings, and never moves parts already on the destination. The
previous Arrange is a separate history entry. One Undo returns the group
and removes the plate if that confirmation added it. A changed document,
lost write access, or cancellation prevents applying the proposal. The
same reference footprint is used throughout; no operation verifies fit
on an assigned printer.

## Fill the bed with copies

[Fill the bed (#1957)](https://github.com/prism3d-app/prism3d/issues/1957)
uses the active plate menu. It requires an explicit selection and copies
only unlocked printable parts. All existing printable bounds, including
those of the selected originals, are obstacles. The worker takes turns
among the selected shapes, using the same footprint, candidate anchors
and clearance as Arrange. It searches in XY without changing the source
orientation or height.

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
