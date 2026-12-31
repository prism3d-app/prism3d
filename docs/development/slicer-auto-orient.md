# Slicer Auto Orient

**Auto Orient** ([#2005](https://github.com/prism3d-app/prism3d/issues/2005))
sits beside **Reduce supports**. It does not replace it. Reduce supports still
estimates support exposure and waits for Apply turn or Cancel. Its worker
message stays `{ type: "turn" }`.

Auto Orient sends `{ type: "orient" }`. The selected parts turn immediately.
There is no estimate, no percentage, and no Apply or Cancel step.

## Search

The score is the same support exposure Reduce supports uses: the projected
area of facets whose outward normals point more than 45° below horizontal,
excluding facets on the contact plane. A change must improve that score by at
least 5% and by more than 0.000001 mm². The same per-request facet budget
applies. Geometry that cannot be checked does not move.

The search is about the plate X, Y, and Z axes. It is not limited to the six
signed plate axes and eight largest mesh-face directions Reduce supports
tries. It also tries up directions in fixed 15° steps about X and about Y, so
a tilt between those bins can win. Turning about Z does not change exposure
once the up direction is fixed. Pure yaw is still a candidate, and it is
rejected when exposure does not improve. After a better up direction is
chosen, the twist about that axis is the smallest turn from the current
orientation.

The correction is one rigid rotation in the plate frame. The occurrence's
placed XY bounds center stays where it is, and the lowest vertex rests at
Z=0. This is not packing, and it does not arrange other parts.

## Locks and history

A locked plate is not oriented. A selection with no unlocked part is not
oriented. The refusal is the same panel Reduce supports uses, titled
"Cannot orient automatically": Rotate by hand opens the existing Rotate tool,
and Back closes the panel. A locked plate uses that same panel. The
plate-locked wording is the one Reduce supports already shows.

A mixed selection skips locked parts. Every accepted correction is one
existing `position-parts` edit, so one undo restores the whole change.
Several parts share one status line and do not open a results dialog.
