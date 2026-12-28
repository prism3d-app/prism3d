# Slicer engine

[`slicer-engine`](../../apps/slicer/engine/src/lib.rs) is the Rust library for Prism3D's
browser slicer. It turns a placed mesh into layer outlines, then plans extrusion paths. There is no
file reader, worker, server job or printer output in the library. See
[ADR 0034](../adr/0034-slicing.md) and [#1167](https://github.com/prism3d-app/prism3d/issues/1167).

## Mesh to sections

`sections` borrows a slice of triangles. Use micrometres, with the bed at Z = 0 and vertices
counterclockwise as seen from outside each solid. Give `LayerHeights` the first layer thickness
and the thickness of each subsequent layer. Both must be positive. The result is a list of
`Section`s from the bed up, including empty layers between solids. Each gives the layer's
bottom and top, islands of material with any holes, and the endpoints of any gaps closed.

- Sample halfway between bottom and top. For a 0.3 mm first layer and 0.2 mm thereafter,
  sample at 0.15, 0.4, 0.6 mm and so on. A face spans a plane when its lowest vertex
  is at or below the plane and its highest is above it. A flat cap on a sampling plane
  thus rounds the height down by half a layer. Horizontal faces contribute no segments.
- Compute intersections with integer arithmetic, keeping half-micron Z values exact.
  Round XY to the nearest micron, ties towards positive infinity. Discard point contacts.
- Match directed endpoints exactly first. If two edges both enter or both leave
  a point, follow the ring without relying on direction. Report the first conflict
  on that ring. Keep the majority winding so reversed faces do not change a nested
  solid into a hole. On a tie, count enclosing rings: odd depth means a hole.
  Stop with a location if that walk reaches a branch or open end.
- In XY order, join each remaining end to the
  nearest unmatched start within 49 µm (Euclidean distance), breaking ties in XY order.
  Report each join on its layer. An unmatched end fails with its position and one-based
  layer number. No vertex of the input changes. This is not mesh repair: an opening
  between sampling planes, such as a missing flat cap, need not break a section.
- Combine loops by nonzero winding. Overlapping or nested outward-wound solid shells
  add material; a through-hole winds the other way. Entirely inverted shells cannot
  be distinguished from intentional cavities by this step. Output outer rings run
  counterclockwise and holes clockwise. Rings begin
  at the least XY point without repeating it at the end. Holes and islands are sorted
  by their vertices, not input face order.

## Detecting overhang demand

The bed-only regular-support work in [#1168](https://github.com/prism3d-app/prism3d/issues/1168)
starts with `support_demand`. It compares the original section masks, not the
wall interiors or completed toolpaths. The first (bed) layer does not request
support. On each subsequent layer, subtract the area covered by the lower
section after growing it by the configured `OverhangSlope`: 0–200 µm horizontally
per 100 µm vertically, measured between the actual sampling midpoints. Round
the final distance down to the micron grid; use a bevel at convex corners to
avoid treating long mitres as supportable. Zero uses the lower mask directly.
The result is a list of nonempty demands with one-based layer numbers.

An overhang mask is a request, not proof of coverage or printability. This
step does not exempt bridges, decide what the bed can reach, or lay any lines.

Validate and yield on each layer, again between offset and subtraction, and
at completion. Allow up to 10,000 layers, 65,536 points in a mask or overlay
input, the section sweep's 262,144 potential edge pairs per operation, 32
million points and edge pairs of accumulated work, and one million retained
demand points. Bad input, exhausted limits and cancellation never return
a partial list. The [support-demand tests](../../apps/slicer/engine/tests/support/mod.rs)
check exact ledge and roof masks, unchanged straight layers, and bounded
failure and retry.

## Bed-only regular supports

`bed_supports` computes demand, then finds the highest existing support layer
whose top is at or below the overhang's layer bottom minus the resolved Z gap.
Do not move the model, round the gap down or invent an extra layer.
`section_xy_gap` is 0–40 mm from the original model section masks; the Z gap
is nonnegative and at most the engine's Z extent.
An XY column must be clear from the bed through that layer, and no model
material may block it in the remaining Z gap. On occupied layers expand the
model keep-out by the XY gap with a limited mitre. For a positive gap add
3 µm plus the gap divided by 1,024 and rounded up, for integer rounding and
near-straight bevels. A zero XY gap removes the unexpanded model mask.

Each contact names the original one-based model layer and keeps its demand,
reachable area, and unreachable area separate. No eligible layer means
none of the demand can be reached. A hole remains empty unless it lies
beneath reachable demand. Accumulate the expanded keep-out once from the
bed up; then union the reachable columns from the top down to obtain one
mask per layer. Adjacent layers can share the same retained mask. Do not
reroute blocked columns or place support on the part.

`support_paths` turns those masks into X-directed `Support` paths. Set a
bead width of 0.1–4 mm and a pitch between one bead width and 40 mm. All
layers use the same rows at integer multiples of the pitch in Y, including
negative coordinates. Inset the centre domain by half a bead rounded out
plus 5 µm for end caps, joins and hatch rounding. Above the bed clip each
stroke to strokes actually planned below it on the same row. This leaves
unprintable or off-lattice strips empty rather than widening them into a
clearance gap. Paths use ordinary width × layer-height flow at the original
layer's top Z.

Report the reachable area still unbacked by the planned beads on its
original model layer. Measure conservative strips between stroke endpoints,
rounding half-width down to the grid and not crediting the end caps. The
shortfall includes intentional gaps in sparse rows; it is not the same as
unreachable geometry, and neither mask is a simulation or a printability
verdict. Speed, material, interfaces, painting, tree supports, and rafts
remain separate.

**Integration precondition:** This planner does not see the model's actual
extrusions. A widened thin wall can extend outside its section and into a
column that the planner reports as reachable. Before exposing the result for
printing, the caller must verify the requested clearance between swept support
beads and actual model bead footprints, including any model plastic outside
the section, and check the build area. If that check is unavailable, do not
offer the result as printable. Do not inflate the demand sections to stand
in for model bead keep-outs: that would also change which overhangs request
support.

The reachability and hatch stages each bound mask and overlay input at
65,536 points and use the section sweep's pair bound. They allow 32 million
mask work units and one million additional retained points per stage.
Hatching also has the shared row and crossing budgets and a cap of 16,384
strokes per support layer. Yield between layers and expensive overlays, and
during hatch scanning. Invalid settings, cancellation and exhausted limits
return no partial plans. The [bed-only tests](../../apps/slicer/engine/tests/support/bed.rs)
and [path tests](../../apps/slicer/engine/tests/support/paths.rs) check blocked
columns, actual Z and XY gaps, empty holes, and bead geometry and residuals.

## Sections to walls

Pass the sections, `WallSettings` and a checkpoint to `walls`. The returned `WallPlan`
has one `WallLayer` for each input layer and a list of changes to details across layers.
Each extrusion is one continuous open stroke or closed circuit with an outer or inner
wall role. `Extrusion::segments()` gives the start, end and bead width of each move in
order. `widths` includes the closing move of a circuit; the points do not repeat its
start. The step does not choose a seam, travel move, material, speed or printer.
`interior` is the remaining area for solid and sparse fill, not the original cross section.

- Set nozzle diameter (0.1–2 mm), nominal width (at most 4 mm) and wall count (1–32).
  `WallSettings::try_new` sets the minimum feature size to 25% of the nozzle diameter
  and minimum line width to 85%, rounding up to the grid. `with_thresholds` replaces both
  values. Require 0 < minimum feature ≤ minimum line ≤ nominal width.
- Offset into material from every outside and hole, first by half a line, then by whole
  widths until the requested count or the end of the available area. A hole's wall centre
  is **outside** the opening. Compare spans including half a bead on each side against
  the section, within 0.05 mm, excluding deliberately altered details.
- To locate material that can hold two complete shells and printable fill,
  shrink and re-expand by the requested wall depth plus half the minimum line,
  rounding down just inside the threshold. Check the remaining width on a
  doubled grid so a 0.339 mm strip does not pass a 0.34 mm minimum.
  Ignore rounding slivers up to 4 µm thick only below the configured
  minimum feature size, never detached islands.
- Elsewhere choose the nearest whole number of nominal lines across the local
  thickness (ties up), at most twice the requested wall count. Use two if two
  minimum lines fit, even below two nominal widths. Never add a line that
  would take another below its minimum. Divide two lines equally. With three
  or more, keep the outside pair nominal when possible and share the rest
  among the inner lines, adjusting the outside pair when necessary. Round
  cumulative widths so no micron is counted twice or lost.
- For example, with a 0.4 mm nozzle, 0.42 mm nominal and 0.34 mm minimum, a
  0.8 mm band takes two 0.4 mm lines. With two requested walls per side,
  1.3 mm takes 0.42 + 0.46 + 0.42 mm, and 2 mm takes 0.42 + 0.58 + 0.58 +
  0.42 mm. With 1, 2, 3 and 4 walls per side, fill starts at 1.18, 2.02,
  2.86 and 3.70 mm respectively. At **each** count the widest permitted
  line is 0.679 mm, just short of two minimum lines. In general the cap is
  the larger of that single-line limit and 1.5 nominal lines rounded up,
  never above 4 mm. If a custom minimum leaves no valid split at the cap,
  report `Incomplete` rather than exceeding the cap.
- A changing branch can hold its previous count up to one sixth of a nominal
  width beyond the nearest-count transition. Recompute widths from the real
  thickness on every move and switch immediately if a bound would break.
  Disconnected strips of fill use the same margin when replacing them by
  walls is possible. An unbroken printable strip goes to `interior` even if
  only 0.34–0.8 mm wide. The fill stage must lay one or two lines **along**
  such a strip, not short zigzags across it.
- For a uniform tube, derive thickness from area divided by mean perimeter.
  Growing the opening must reconstruct the shell **and** shrinking the shell
  must reconstruct the opening. Either direction by itself can hide a fin
  on the other face. Reject a local difference that can contain a minimum
  feature, even when the total error is small. If either check fails, trace
  local widths instead of using the mean again.
  For uniform ribbons, find the last nonempty inset on a doubled grid and check
  that expanding it restores the area and holes without losing a local
  feature. Simple straight and bent ribs can
  follow that ribbon. A narrow annulus follows the opening, offset outwards by
  half a line plus two micrometres for rounding.
  For a compact convex shape, the last grid cell can lose the orientation
  of the sides. Check the diameter against four times area divided by
  perimeter (the inscribed circle touches every side), within 2 µm.
  Use this check only with room for a nominal line plus a minimum feature
  and with angles that fit the regular 45° mitre limit.
- For networks and changing widths, build a local segment Voronoi diagram.
  Use original boundary segments, including holes, not points sampled along them.
  A contour shortcut must follow the original run to within 5 µm, keep sharp
  bends and winding and stay clear of nonincident edges and other rings.
  A bounding-box tree finds sites within reach of the largest narrow-wall disc.
  For each pair, keep the part of the bisector where neither a segment nor
  an endpoint is closer. Test line/line, line/reflex vertex and vertex/vertex
  pairs. Trace the adjacent sides of acute points on both narrow and wide
  islands. Before clipping, distinguish a point from a short turn at an
  end cap: require the printable bisector to extend at least 1.5 times
  the radius of the disc where the branch joins the rest of the part.
  Start at the first disc that fits a minimum line. On a faceted curve
  this can be several edges from the apex. Discount the sub-minimum
  wedge from the `Incomplete` check. If the cut leaves no printable
  branch, follow the original outline with the wall loops.
- Approximate the resulting curves by chords with up to 5 µm centre deviation
  and 10 µm width interpolation error. Clip **after** finding the diagram,
  against material already covered by regular loops. Otherwise cutting a rib
  off its body invents a taper to zero and a false warning. Snap centres to the
  micron grid and coalesce nodes within 4 µm to keep a nearly tied junction
  together. Trace from ends and junctions, then trace closed circuits. Split
  a taper at width thresholds and give each move its mean bead width.
  Apply count hysteresis outwards from the narrowest part of each
  branch, not from whichever end happens to sort first in XY. Keep
  branches continuous through bends and width changes; a gap or a change of
  line count starts new paths.
- At a branch end, check the outer reach of the terminal disc, not just
  its centre, before pruning a short spur. Around a reflex site the medial
  line bends even when the opposite corner is square. At convex source
  corners between 45° and 135°, recover the intersection of the two inset
  faces and carry the cumulative inset through the parallel lanes. Stop at
  a straight or another bend. Leave sharper points to the tip rule above.
- At a junction, measure each entering strip away from its shared disc.
  For four or more arms, assign the intersecting area by angle bisectors
  and shorten each stroke by its share. A six-way junction with equal
  angles trims about 0.26 mm from each 0.6 mm arm. A broad junction can
  have its own perimeter loops. Derive them from the shrunken core to
  avoid amplifying rounding at the bevels. At a pointed taper, inset
  from the same end face where the variable tracks stop, merging
  rounding bevels of up to 2 µm per axis on the constructed mask. A remaining
  island must fit a minimum line to pass to fill. If a narrow isolated feature
  has no usable branch, try a minimum bead on the longest safe inset edge
  and report `Incomplete` even if that partial stroke fits.
- With a 0.4 mm nozzle a 0.09 mm rib is skipped with a warning, a 0.15 mm rib gets a
  0.34 mm line with a note, and a 0.34 mm rib keeps its width. Before widening, check
  the footprint against the far side of an opening, other islands and earlier
  strokes. The near face of a rib may move into the available space, but
  touching the far side would close the gap. Winding puts material to the
  left of each directed edge, so the same test handles holes and exterior
  slots. Keep original-width strokes first, then widen longer runs first
  with lengths rounded to 4 µm and XY as the tie-breaker. Identify
  connected runs by their branch, not by the note's location. Restore branch order
  and join accepted widenings to their neighbours. Skip an unsafe widening with
  a distinct warning. If no wall survives, fail rather than return an empty plan.
- A change names its first position and inclusive one-based layer range. Match it once
  to the nearest location with the same change on the preceding layer, within one minimum
  feature size. Ties break by XY. A break in the run starts a new group.

The [wall material checks](../../apps/slicer/engine/tests/walls/coverage.rs) compare
line length times width plus remaining interior and any independently known, reported
omissions with the polygon area. Allow 10% for open ends and overlap at junctions.
This estimates material, not spatial coverage; the tests also check arm tips, junctions,
hole sizes, and local widths. A network whose lines account for less than 90% without
an identified omission gets an `Incomplete` warning. Deliberate widening has its own
width and location tests instead of an area target.

The [thickness sweep](../../apps/slicer/engine/tests/walls/thickness.rs)
checks 0.35–3 mm in 0.05 mm steps on an 80 mm rib, square tube and 360-edge
round tube, each at 0° and 17° and counts 1–4. Require 97–103% material
including fill. Independently sweep the paths at double resolution and
compare the union with the input: measure uncovered material, overlap
and spill separately. Each move uses its own width up to the shared
mitre. Check the taper every 0.05 mm for gaps and overlaps; sample all
six sectors at each of 49 junctions. Check the 1.3 mm
rib/block join every micron for 1 mm on either side of the cut, requiring
no gap or overlap. These are geometric estimates, not a
simulation of deposited plastic.

The [point tests](../../apps/slicer/engine/tests/walls/thickness/tips.rs)
subtract the union of round-ended moves and fill from the model and
measure the distance to plastic at every tip. They check 5-, 6-, 8- and
12-point stars and spikes from 8° to 90°, each at 0°, 7° and 17°.
At 0°, 17° and 63°, sweep 10 mm fins (isolated and on a block) with
0.6–4 mm bases and five-point stars of radius 2–10 mm, in 0.1 mm steps.
Check that missing area changes by less than 0.25 mm² per step and that
plastic starts within 20 µm of the first printable disc's leading edge.

The [independent geometry checks](../../apps/slicer/engine/src/walls/narrow/axis/tests.rs)
compare chord endpoints and midpoints to the two nearest distinct contacts on
**all** source edges. A 5 µm centre error can change their distance difference
by 10 µm. Check connectivity and sweep coverage on a 100 µm lattice, allowing
the half-diagonal of a sample cell. For each uncovered sample, search for an
inscribed disc of the wall's local bead width containing it. Such a disc can
grow into a maximal disc, so this tests the ideal without reusing the diagram.
Only excuse a sample if no such disc fits and it is within one bead width of
a convex source corner. The tests report raw and ideal misses separately.

## Walls to solid tops and bottoms

Call `solids` with the original sections, `WallPlan::layers` from the same stack,
`SolidSettings` and a checkpoint. Use the same `WallSettings` for bead widths.
The wall count has already been applied. A `SolidLayer` keeps its Z bounds, the
solid footprint and paths, and the remaining `interior`. It does not fill that
remaining space or add any finishing pass.

- Set `ShellDepth` separately for `top` and `bottom`. Count the surface itself.
  A zero count disables that side. Otherwise use at least the requested number
  of layers and extend inward until their actual heights reach `minimum` (0 to
  10,000 mm), or material ends. For example, with a 0.3 mm first layer, 0.2 mm
  thereafter, one layer and a 0.5 mm minimum on each side, the bottom needs two
  layers and the top of a tall part needs three.
- Start with the current wall interior. An XY column can remain unfilled only
  where every intervening wall interior above and below covers it to the
  respective depth. A missing neighbour ends coverage. This backs ledges and
  the walls of sloped faces, including steps narrower than a wall. A vertical
  wall needs no extra backing. Subtract that remaining interior **once**, even
  where top and bottom depths overlap.
- Compare with the original neighbouring **sections**, not the wall insets,
  for `exposed_top` and `exposed_bottom`. On a one-layer plate, the top owns
  any shared area. Plan paths in `Top`, `Bottom`, `InternalSolid` order. A
  strip narrower than one printable bead borrows room from the unassigned area.
  Keep the exact exposure masks separate from this adjustment. Never extend
  fill outside the current wall interior.
- Alternate X and Y lines, starting with X. Divide the span into adjacent
  bands, rounding cumulative edges to the grid. Pair sorted intersections
  including hole edges. A crossing at a vertex belongs to the edge for which
  it is the lower endpoint. Each span is a separate stroke: no extrusion
  connects it across a hole. Run lengthwise on narrow rectangles and reuse
  the wall fitter for narrow ribs and concentric bands. For the latter,
  coalesce bevels of at most 2 µm per axis on the generated opening before
  checking both offset directions. Do not change the source opening.
- `SolidLayer::moves()` yields each extrusion segment, including closing moves,
  with its role, endpoints, width and `Flow`. Flow is volume per path length
  (µm³/µm), using the rectangular material estimate from the wall checks:
  multiply the local width by this layer's height. A 420 µm bead uses 126,000
  µm³/µm on a 300 µm first layer and 84,000 µm³/µm on a 200 µm layer.

The [solid tests](../../apps/slicer/engine/tests/solids/surfaces.rs) check exact
terrace areas and paths, oblique ribs, inclines in both directions and openings.
The [coverage tests](../../apps/slicer/engine/tests/solids/coverage.rs) sweep
the paths on a 50-layer dome, a stepped block and a straight control. Require
less than 3% uncovered and less than 3% duplicate area per solid layer. Check
both solid and whole-section material against area within 3%.

## Remaining interior and ironing

Call `infill` with the solid layers and `InfillSettings`, using the same bead settings as
the walls and solid shells. Append each `InfillLayer` after the solid paths at that layer's
top Z. It contains only new paths and keeps the same Z bounds. `moves()` resolves each
move's width and volume per unit length using the actual layer height, including the first
layer. There are no travel moves or motion settings.

- Density is a whole percent. Zero leaves the remaining interior empty. At 100%, reuse
  the solid hatch with `InternalSolid` paths, regardless of pattern. Never fill the solid
  shell again. At intermediate densities, `minimum_sparse_area` can make an individual
  connected interior solid if its outer area **minus** its holes is strictly below the
  threshold. Use square micrometres (15 mm² is 15,000,000 µm²); zero disables it.
- Rectilinear alternates X and Y from the bed, including empty layers in the count.
  Grid prints X then Y on each island at half the requested density **per family**.
  For width $w$ and density fraction $d$, round pitch to the nearest micron: $w/d$
  for rectilinear and $2w/d$ for grid. Centre each lattice in its usable span. If
  the final band is fractional, share its material across the family by reducing
  flow, not by adding a full extra bead. Crossings still deposit both lines locally.
- Concentric starts half a pitch in and offsets from the original mask by whole
  pitches thereafter. Print each resulting exterior and its holes before the next
  offset. The loops can split or disappear; there is no travel extrusion between
  them. If the first pitch does not fit an otherwise printable pocket, use a close
  contour and reduce its flow against that pocket's net area. A last band that
  collapses to a line or point does not get a contour. Sparse patterns keep the
  existing lengthwise strip fit in a narrow region that cannot hold two nominal
  beads; scale the fitted strokes' volume by density rather than filling it solid.
- Ordinary sparse and ironing centres run on masks inset by half their track width
  (rounded out) plus 2 µm for grid rounding. There is no intentional overlap into
  walls or solid backing. The dense strip fit uses the same coverage rules as
  solid fill. Infill density estimates deposited volume, not the exact covered
  area: finite bands, holes, corners and crossings affect that estimate.
- Ironing is independent of infill density. Use only `exposed_top`, not the
  area assigned to `Top` paths or other solid fill. A `Top` path can borrow backing;
  an ironing path cannot. The pass uses 100 µm pitch, a track at most 100 µm wide
  and 10% of that track's normal flow. Start along Y on the bed layer and alternate
  thereafter, opposite the nominal solid hatch. A strip too small to fit this pass
  stays as printed. Ironing follows all infill at the same Z under its own `Ironing`
  role. Pair crossings around holes just as for the solid hatch.

The [infill tests](../../apps/slicer/engine/tests/infill/mod.rs) check endpoints,
alternation, grid volume, concentric offsets, narrow strips and disconnected regions.
The [surface tests](../../apps/slicer/engine/tests/infill/surfaces.rs) check holes,
exact terraces, flow, Z, and path order on rotated mesh fixtures with reversed faces.

## First-layer skirt

For the first increment of [#1168](https://github.com/prism3d-app/prism3d/issues/1168),
`skirt` adds priming paths. Pass the first-layer XY keep-out and actual first
layer height. For ordinary walls the first `Section` supplies that geometry;
any intentionally widened wall footprint outside the section must be included
by the caller. The skirt uses the convex hull of all supplied exteriors, not
the wall interior or a projection of upper layers. A concave bay, gap between
parts, or through-hole does not get a separate circuit. A model above an empty
first layer does not get a skirt on the bed.

Choose 1–32 circuits, a uniform width of 0.1–4 mm and a positive gap measured
from the hull to the nearest bead edge. The gap plus the number of circuits
times the width must not exceed 40 mm. Omit the step to disable it. Offset the
same hull for every pass using integer arithmetic and the 45° mitre limit.
Round half a bead up to the grid and add 3 µm plus one part in 1,024 of the
nominal reach, rounded up, to allow for grid rounding and near-straight bevels.
Place each subsequent circuit one bead width farther out. This is clearance
from the hull, not a uniform gap to every contour; the skirt can be farther
from the part across a bay or between parts.

The output uses the shared `Extrusion` contract, with `Role::Skirt`, canonical
closed paths in inside-to-outside order and normal width × first-layer-height
flow. Print these before model paths at the same first-layer Z. The engine
does not choose material or perform a build-area or travel check; the caller
must check the skirt and its bead width against the build area before offering
it. Brims need their own paths: offsets that have not yet merged may still be
less than a bead apart between nearby parts, so treating skirts as brims could
deposit material twice there. Regular/tree supports, rafts, painting, and
separate interface material are also outside this increment. App Help belongs
with exposing engine capabilities in [#1174](https://github.com/prism3d-app/prism3d/issues/1174).

The [skirt tests](../../apps/slicer/engine/tests/skirt/mod.rs) use an original
square tube, pairs of blocks, a slanted notch, and a full dial plate. They check
paths, including the closing move, bead clearance, pitch, Z and flow.

## Progress and limits

The async checkpoint reports completed faces or layers and the total for that stage.
The caller can yield to its event loop there. Return `ControlFlow::Break(())` for
`SectionError::Cancelled`. No partial sections escape. A caller that never suspends
computes the entire result synchronously. The worker and its memory policy belong to
[#1174](https://github.com/prism3d-app/prism3d/issues/1174).

| Resource | Maximum |
| --- | ---: |
| Absolute XY, Z above bed, or layer height | 10,000 mm |
| Input triangles | 4,500,000 |
| Layers | 10,000 |
| Face-plane cuts, including point contacts | 32,000,000 |
| Active faces per plane | 65,536 |
| Gaps per layer | 128 |
| Rings with corrected winding per layer | 128 |
| Pairs with overlapping XY boxes per layer | 262,144 |
| Output rings | 300,000 |
| Vertices in all output rings | 12,000,000 |

Index each face only at its first sampling plane and expire it after its last.
Check for cancellation every 4,096 faces and before each layer. Only one layer
of cuts is held at once. A sweep counts overlapping boxes in O(n log n) before
polygon union. A large number of parallel edges with overlapping X ranges alone
doesn't exhaust the pair budget. Dense crossings and coincident edges can.

These are work and storage limits, not a guarantee of available browser memory.
At the limits the input mesh occupies 162 MB, face records 36 MB before spare
capacity, one plane of segments about 1 MB and output coordinates 96 MB, plus
ring, warning and temporary working storage.

Wall planning checks for cancellation before each layer, between islands or details
and during clearance after 1,024 units of geometry work, and once before
returning. Matching reports charges each prior location inspected and
tracks different change kinds at the same point separately. It limits one polygon input
to 65,536 points and each temporary diagram to 262,144 chords. The 20 million
point and geometry comparison budget resets on each layer. `ComplexLayer`
identifies the layer that exhausted it. The entire plan retains at most
16 million points (up to 192 MB for XY and widths),
one million paths and interior rings, and 300,000 grouped detail changes. Consecutive
layers with exactly equal regions share the same wall and interior slices. Charge
their storage once, but check the input and cancellation, advance Z and extend
detail runs on every layer. A failure returns no partial plan.

Solid planning checks for cancellation during input validation, at each layer
and neighbour, before fitting each region, every 128 hatch rows and at completion.
It accepts up to 10,000 contiguous layers starting at the bed. Limit each polygon
set to 65,536 vertices. Use the section sweep's 262,144 pair budget before
intersecting different neighbours. Limit a hatch to 65,536 rows and 262,144
crossings. The stack budget is 256 million geometry work units, 16 million
retained polygon and path points, and two million paths. `SolidError` distinguishes
bad input, a band that cannot fit legal widths, resource limits and cancellation.
Discard the entire result on failure.

Infill uses a fresh solid-fill budget with the same stack, path, point and hatch limits.
It validates only the masks it uses. Before an inset, bound potential intersections
of generated edges with expanded source boxes and charge their count to the work
budget. This is conservative: complicated nearby edges can exhaust the 262,144-pair
limit even if the actual offset would produce fewer crossings. Yield at each layer,
before each inset or dense fit, every 128 hatch edges and rows, and at completion.
Return the shared fill error on invalid geometry, limits or cancellation, with no
partial stack. Browser memory policy still belongs to #1174.

Skirt planning accepts up to 65,536 first-layer exterior points and 4,096
points on their convex hull. Use the section sweep's 262,144 pair budget for
expanded hull edges before each offset. Conservatively refuse dense near
contacts even when the final circuit might be simple. The stage retains at
most 262,144 path points and yields before computing the hull, before each
offset, and once before returning. Invalid input, unusable outlines, limits
and cancellation return no partial paths.

The [print-scale check](../../apps/slicer/engine/tests/infill/limits.rs) fills
499 layers of a 200 × 200 mm interior at 15% grid density and irons the cap.
It checks 76 sparse paths per layer within 1% of the target material and 1,999
finishing paths, 39,923 paths in all. This starts with layer masks, not a mesh;
the section tests below independently exercise multi-million-triangle inputs.

## Checks

```sh
cargo test --locked -p slicer-engine
rustup target add wasm32-unknown-unknown
cargo build --locked -p slicer-engine --tests --target wasm32-unknown-unknown
```

The WebAssembly check links the same test executables but does not run a browser.
The [original fixture builders](../../apps/slicer/engine/tests/fixtures/mod.rs)
include a tube with a through-hole, tapered and straight blocks, and three workloads
at 0.1 mm layer height:

| Test filter | Model | Layers | Cuts |
| --- | --- | ---: | ---: |
| `textured_barrel` | Curved, ridged surface with 2,050,048 triangles | 1,000 | 2,048,000 |
| `dial_plate` | 100 separate toothed dials, 25,600 cuts per layer | 80 | 2,048,000 |
| `tall_column` | Fluted column, 200 mm high | 2,000 | 3,072,000 |

Run `cargo test --locked --release -p slicer-engine --test sections` with a filter above.
To measure memory without the compiler, run the test binary directly under the
platform's `time` utility. The same Rust suite runs under Wasmtime with
`cargo build --locked --release -p slicer-engine --tests --target wasm32-wasip1`
and `wasmtime run target/wasm32-wasip1/release/deps/sections-*.wasm textured_barrel`
in a clean build. WASI lets the test harness accept a filter and print results;
it's not the browser target.

### Wall planning at print sizes

The [organiser tests](../../apps/slicer/engine/tests/walls/sizes.rs) start with
sections, not meshes. Each repeats the same outline at 0.2 mm layer height with
a 0.4 mm nozzle, 0.42 mm nominal width and two requested walls. The size is cell
pitch times cell count; the last outside wall adds its thickness. The tests check
each grid span once, with no stop at a bend. A 0.8 mm divider gets a pair of
0.4 mm lines from neighbouring loops.

The six size tests include a 40×40 grid at 500 layers (3,276 paths per
layer), an 80 mm box (eight paths) and a paired 200 mm organiser (17 loops).

The [rotation tests](../../apps/slicer/engine/tests/walls/varied.rs) start at
10° and 37°. At each angle, plan 250 identical sections, then another 250
turning by 0.1° each layer. Debug builds use only three layers for the turning
case. All walls are 0.6 mm. The tests compare path counts, detail reports and
material balance to the unrotated part, not to a time limit. Transform the
wall centres back to model coordinates and require each to be within
50 µm of a reference segment, independent of its subdivision.

Run the release binaries under `/usr/bin/time -l` with the filters below,
one test thread and `--nocapture`. Measurements on macOS arm64 (18 cores,
load average 7–8), Rust 1.99.1, Wasmtime 52.0.1. Times include startup,
fixture creation and checks. CPU is user plus system time. Peak RSS includes
the runtime, not just WASI linear memory, which was capped at 128 MiB with
`-W max-memory-size=134217728 -W trap-on-grow-failure=y`.

| Filter | Native elapsed s / CPU s / MiB | WASI elapsed s / CPU s / MiB |
| --- | ---: | ---: |
| `walls::sizes::` | 0.09 / 0.09 / 63.1 | 0.39 / 1.05 / 163.2 |
| `walls::varied::` | 27.67 / 24.42 / 138.2 | 24.98 / 24.84 / 94.5 |

Across 6,000 layers in the rotation tests, the largest change in material
balance was 0.069%. Path counts stayed constant for each model: 36 for
straight organisers, 450 and 222 for the 60 and 200 mm rounded organisers,
and 353 and 1,601 for the 8×8 and 20×20 honeycombs. Rounded junctions require
additional starts where the number of printable lines changes.

These tests compare section geometry with known model dimensions. They do not
compare printer files or establish printer support; server slicer comparisons belong
to [#1175](https://github.com/prism3d-app/prism3d/issues/1175).
