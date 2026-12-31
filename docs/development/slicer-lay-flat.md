# Seating an occurrence on a selected face

[#1914](https://github.com/prism3d-app/prism3d/issues/1914) implements the
geometry behind [Lay flat](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=23-2825).
[#1917](https://github.com/prism3d-app/prism3d/issues/1917) connects it to the
shared Slicer viewport and the existing placement history. The nearest drawn
mesh occludes the others, even if its face is refused. The pick highlights a
connected planar patch, not an individual tessellation triangle or a face
inferred from the bounds. On a dense leaf, an explicit pick builds topology
only for triangles at the picked plane and their true edge neighbors, using
the existing mesh chunk bounds and original vertices. The topology budget
still applies to that subset; a patch over budget is refused, not truncated.
Hover does not build this topology or guess which dense faces can be seated.

[`layFlat`](../../apps/slicer/web/src/placement/lay-flat.ts) takes one pick
in the active plate's coordinates: the triangles of the selected face and
the point the person picked. The other input is the occurrence's complete
set of mesh leaves, each with its current plate-local transform. Keep the
pick and the meshes tied to the same current geometry revision. Do not
pass a rendered normal or use a transformed bounding box as the face.

The operation checks that the triangles agree on a plane to within 0.0001 mm
and that their normals agree, allowing opposite winding. It then checks
the referenced vertices of every leaf against the plane. The geometry must
be entirely on one side, apart from the seating tolerance. This makes the
inward direction independent of winding, including for mirrored imports.
A curved patch, a degenerate face, geometry that straddles the plane, and
an ambiguous coplanar-only mesh are refused rather than pushed through
the plate or silently seated on another face.

The result is one plate-space correction for the entire occurrence. Rotate
the inward direction to +Z with the shortest turn; when exactly opposite,
use a half-turn about plate X. Translate so the picked point keeps its X
and Y and lands at Z=0. This keeps all leaf relationships intact. The
editor composes the correction after the existing placement in one undoable
command. Changing geometry before confirmation, canceling, refusal, and an
already-seated result do not enter history. This manual tool does not consult
plate or part locks. Automatic orientation, physical build-volume checks, and
durable Library serialization are separate.
