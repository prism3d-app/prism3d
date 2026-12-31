# Seating an occurrence on a hull face or one triangle

[#2004](https://github.com/prism3d-app/prism3d/issues/2004) replaces Lay flat with
Lay on Face. The person picks a face and confirms before the part moves. Exactly
one mode is selected. Convex hull is selected when the tool opens. Switching
mode clears an unconfirmed pick. The mode control is a radio group: arrow keys
change it only while that control has focus. Arrow keys still aim the plate
cursor when focus is on the plate or the canvas. F starts the tool. Space picks,
Enter confirms, and Escape or Cancel leaves the placement unchanged. The panel
is shown as soon as the tool is active.

The picked point keeps its X and Y and lands at Z=0. One plate-space correction
covers the whole occurrence, including every piece, and is committed as one
`lay-flat` history command. Plate and part locks do not block this manual edit.
Cancel, Escape, a refusal, a zero-area triangle, and an already-seated face do
not enter history. One undo restores the previous placement.

## Convex hull

Build a deterministic convex hull of the occurrence's plate-space vertices and
pick a face of that hull, not a mesh patch. Coplanar hull triangles are one
face. The hull is drawn with the existing stroke marks; there is no separate
hull renderer. A curved mesh is not a refusal in this mode. Seat the chosen
face with [`layFlat`](../../apps/slicer/web/src/placement/lay-flat.ts). If the
part cannot rest on that face, do not move it. Use Choose again and Cancel. Do
not call the hull face a triangle, and do not add a hull-only refusal sentence.

## Triangular facet

Pick the single hit triangle. Do not require a connected planar patch, and do
not refuse only because the surrounding surface is curved. If seating that
triangle would put some of the part below the plate, do not move it. That
refusal uses the existing refusal style and the words: "The part can't rest on
this triangle. Some of it would be below the plate." Choose again and Cancel
stay.

A triangle with no area does not move the part and does not use that sentence.
No separate explanation is shown. The tool stays aimed.

## Seating check

[`layFlat`](../../apps/slicer/web/src/placement/lay-flat.ts) takes the selected
face triangles and the picked point in the active plate's coordinates, plus
every mesh leaf of the occurrence with its current plate-local transform. Keep
the pick and the meshes on the same geometry revision. Do not pass a rendered
normal or use a transformed bounding box as the face.

The triangles must agree on a plane to within 0.0001 mm, and their normals must
agree, allowing opposite winding. Every referenced vertex of every leaf is then
checked against that plane. The geometry must lie entirely on one side, apart
from the seating tolerance, so the inward direction does not depend on winding.
Geometry on both sides is refused as below the plate. A face with no
distinguishable inward side, such as a flat sheet, is refused without that
below-plate result. A degenerate face is refused and, for one triangle with no
area, the tool keeps aiming.

The result is one plate-space correction. Rotate the inward direction to +Z
with the shortest turn; when it is exactly opposite, use a half-turn about
plate X. Translate so the picked point keeps its X and Y and lands at Z=0.
The editor composes that correction after the existing placement. Automatic
orientation is a separate action.
