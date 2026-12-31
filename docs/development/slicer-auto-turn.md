# Slicer automatic Turn

**Reduce supports** ([#1918](https://github.com/prism3d-app/prism3d/issues/1918);
[Slicer Figma](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=23-2817))
is separate from manual Lay flat. It asks the
model worker to evaluate the current plate projection for the selected,
unlocked occurrences. All printable leaves of an occurrence are scored
together in plate space, including their existing transforms. An occurrence
with geometry we cannot check does not move.

## Estimate

The current direction (+Z) is compared with the other five signed plate axes
and at most eight inward face directions. Each normal component is snapped to
quarter steps to group directions; bins are ordered by total surface area.
The largest triangle in a bin supplies the exact direction. Fixed axes and
near-identical directions are not scored twice.

For each direction, find the lowest placed vertex. Sum the projected area of
facets whose outward normals point more than 45° below horizontal. Exclude
facets whose three vertices are within 0.0001 mm of the
lowest vertex plane. This is support **exposure**, not measured support
material: overhangs may be bridged, self-supported, or affected by engine
settings, and the estimate does not test stability, fit, or collisions.

A change must improve the current score by at least 5% and more than the
score comparison tolerance (0.000001 mm²). Between equal scores, prefer the
smallest turn, then fixed candidate order and stable mesh order. The
correction is a rigid rotation in the plate frame: preserve the occurrence’s
placed XY bounds center, and put its new lowest vertex at Z=0. This is not a
packing operation.

## Limits and confirmation

The operation checks at most 64 selected unlocked occurrences and 300,000
facets in one request, in plate order. If an occurrence does not fit the
remaining budget, it is skipped. Degenerate faces contribute nothing.
Per-leaf signed volume corrects consistent reversed winding and mirrored
placements; near-zero volume and an unbalanced sum of facet area normals
are refused. This is not a manifold or watertightness test.

The browser keeps one worker request in flight. Cancel or Escape discards the
pending review, not the worker’s bounded calculation. No placement changes
until Apply turn. Confirmation checks geometry revision, membership identity,
and both plate and part locks again. Invalid or stale work does not consume an
undo entry. One edit commits all accepted corrections on the active plate,
using the existing placement history and reopening behavior.
