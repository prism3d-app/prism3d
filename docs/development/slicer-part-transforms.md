# Slicer part transforms

[#1900](https://github.com/prism3d-app/prism3d/issues/1900) supplies the geometry for
[#1140](https://github.com/prism3d-app/prism3d/issues/1140):
[Move placement](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=29-3619),
[Rotate](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=29-3625),
[Rotate several parts](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=29-3625),
[Scale evenly](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=29-3628)
and [Scale per axis](https://www.figma.com/design/M5ybfBmwgXVFpyKaE4ehn8?node-id=29-3631).
It does not add any controls.

## Inputs and outcomes

[`transformSelection`](../../apps/slicer/web/src/placement/transform-selection.ts) takes
an ordered selection from **one active plate**. Each occurrence supplies its current affine
placement and its **already placed**, axis-aligned min/max bounds in plate-local millimetres.
Use the same plate frame for both; for an imported multi-plate 3MF, account for the plate
origin once at the adapter, as in the [viewport projection](shared-viewport.md#model-ownership).
An untransformed draw body must be supplied an explicit identity placement.

| Edit | Input in X, Y, Z order |
| --- | --- |
| `translate` | Signed `deltaMm` from the starting placement, each component in ±10,000,000 mm. |
| `rotate` | Signed `degrees` relative to the starting placement, each component in ±360°. |
| `scale` | Positive `factors` relative to the starting placement, each in [0.000001, 1,000,000]. Uniform scaling repeats the factor on every axis. |

Success (`ready`) returns one shared viewport `Transform` per input, in the same order:
three linear columns followed by the translation. This is the same affine convention as the
four successive rows of a 3MF placement; no transform is decomposed into separate part angles
or scale values. A refusal returns no transforms and never changes the input.

| Refusal | Meaning |
| --- | --- |
| `empty-selection` | There were no occurrences. |
| `invalid-edit` | An edit value is non-finite or outside the edit's range. |
| `invalid-bounds` | An input box has reversed extrema or coordinates outside the finite numeric envelope. |
| `invalid-transform` | An input placement is singular, non-finite or outside the numeric envelope. |
| `invalid-result` | The composed placement no longer fits the numeric envelope, loses its original handedness, or moves an occurrence's bound beyond the envelope. |

An occurrence-specific refusal carries its zero-based input `index`. The numeric envelope is
±10,000,000 mm for coordinates and ±10,000,000 for linear coefficients, following the
3MF reader's numeric limits. Output bounds are checked conservatively using the transformed
corners of each supplied plate-local box. These checks are not build-volume validation;
flat bounds and parts above, below, or outside a physical bed are not inherently invalid.

## Pivot, axes and composition

The pivot is the center of the union of the supplied bounds, on all three axes, computed once
from the starting selection. It is not the average of the individual part centers or origins.
Axes are fixed to the right-handed, Z-up plate, not the camera or each part. Positive angles
follow the right-hand rule; a multi-axis edit applies X, then Y, then Z about those same plate
axes. For example, +90° about Z turns +X toward +Y. Translation adds a common plate-space
displacement. Rotation and scale move each existing plate-space point relative to the common
pivot, so their edit is composed **after** the occurrence's existing placement. There is no
drop-to-bed correction. Per-axis scale of an already rotated part can produce a non-orthogonal
basis; the affine result keeps it instead of rounding it to a different placement.

## Integration

The worker preview supplies a bounded occurrence index: each entry maps a stable
source/plate/occurrence reference to a consecutive range of draw bodies and their combined
plate-local bounds. It does not make meshes editable on the page. The editor accepts input
against the active plate's current geometry revision, including after undo or redo; an unrelated
slice-plan change does not age out the geometry. Move inputs use the center of the occupied X/Y
bounds and the lowest Z of the selection. Rotate and Scale use values relative to the selection
when that tool opens. They keep that baseline while a sequence of edits is confirmed, so entering
the same XYZ values in different orders gives the same placement.

The document stores a sparse plate-local correction, applied after the original assembly
transforms. It publishes the group edit as one command through the existing
[document history](3mf-round-trip.md#editable-document-identity-and-history). A canceled drag
discards its temporary view transform. A correction follows the occurrence when it moves
between plates, and goes away when that occurrence is deleted. The shared in-process snapshot
retains committed corrections. Slice preparation refuses a plate with unexpressed corrections;
it never falls through to the untouched file. Full Library serialization and physical
build-volume checks are separate from the geometry and placement controls.

In the editor, a primary drag starting on editable geometry translates the selected
occurrence or group in plate XY without changing Z. Use the camera projection at the
start of the gesture. Near edge-on, use only the visible in-plane direction to avoid
large depth changes. Empty space still orbits; explicit Pan, middle-drag, and Measure
keep their own gestures. The preview uses a temporary transform until pointer release,
and cancel or a stale geometry revision commits nothing.

## Copying occurrences

[#1913](https://github.com/prism3d-app/prism3d/issues/1913) uses the same active scene and
geometry revision. Each new group is translated in plate-local +X by one selection width
plus 2 mm from the previous group. The preview reuses the current draw bodies as translucent
instances, with the translation composed after each leaf's placed transform. It is not an
arrangement pass: intersecting XY bounds flag possible overlaps, but disjoint bounds do not
establish physical clearance or build-volume fit.

The count is bounded to 100 new occurrences per command and by the preview body and triangle
budgets. Confirming commits the exact staged corrections against the same geometry revision.
Each copy has a document-issued identity over the original source leaves; copies of copies
still resolve the immutable source, not a chain of intermediate edits. Staging and cancellation
allocate nothing. One undo removes all copies from that command, and redo restores their IDs.
The in-process snapshot carries those identities and placements through reopen.
